import type { ImageGenerationSuccessHandler } from '../hooks/use-image-generation'
import {
  acknowledgeImageTask,
  receiveImageTask,
  submitImageTask,
  ImageTaskError,
} from '../task-api'
import {
  imageAspectMetadata,
  MAX_IMAGE_BATCH_COUNT,
  type GeneratedImage,
  type ImageAspect,
  type ImageGenerationState,
} from '../types'
import {
  imageBrowserDevice,
  imageTaskReceipts,
  loadImageBatch,
  markImageBatchEnded,
  saveImageBatch,
  type ImageBatchCheckpoint,
} from './image-batch-storage'
import {
  createImageLineage,
  imageContextError,
  type ImageEditSource,
} from './image-edit-context'
import {
  createImageBlob,
  decodePngDimensions,
  revokeImageObjectUrl,
} from './image-generation'
import { loadImageHistory } from './image-history'
import { referenceImageFiles, type ImageReferences } from './image-references'

export type ImageBatchScope = {
  ownerId: number | null
  fundingRevision: string
}
const pausedMessage =
  'Batch paused. The started image will finish; remaining images require Continue.'
const initial: ImageGenerationState = {
  status: 'idle',
  imageUrl: null,
  error: null,
  images: [],
  total: 0,
}

export const imageBatchDependencies = {
  load: loadImageBatch,
  save: saveImageBatch,
  markEnded: markImageBatchEnded,
  history: loadImageHistory,
  device: imageBrowserDevice,
  submit: submitImageTask,
  receive: receiveImageTask,
  acknowledge: acknowledgeImageTask,
  receipts: imageTaskReceipts,
  visible: () => document.visibilityState === 'visible',
  newTaskId: () => `${Date.now()}-${crypto.randomUUID()}`,
  lock: async <T>(ownerId: number, work: () => Promise<T>) => {
    if (!navigator.locks) {
      throw new Error(
        'Browser task storage is unavailable. No image request was sent.'
      )
    }
    return navigator.locks.request(
      `orbit-image-batch:${ownerId}`,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) throw new Error('An image batch is active in another tab.')
        return work()
      }
    )
  },
}

/** Server tasks outlive a browser connection; this controller never automatically
 * submits on restore, on visibility restoration, or after an uncertain POST. */
export function createRecoverableImageBatch(
  getScope: () => ImageBatchScope,
  publish: (state: ImageGenerationState) => void,
  success?: ImageGenerationSuccessHandler,
  dependencies = imageBatchDependencies
) {
  let checkpoint: ImageBatchCheckpoint | null = null
  let images: GeneratedImage[] = []
  let controller: AbortController | null = null
  let state = initial
  let currentSuccess = success
  let disposed = false
  let recoverAfterStop = false
  let endAfterStop = false
  const update = (next: ImageGenerationState) => {
    state = { ...next, ownerId: checkpoint?.ownerId ?? getScope().ownerId }
    if (!disposed) publish(state)
  }
  const clearImages = () => {
    images.forEach((image) => revokeImageObjectUrl(image.imageUrl))
    images = []
  }
  const active = (run: AbortController, owner: number) =>
    !disposed &&
    controller === run &&
    !run.signal.aborted &&
    getScope().ownerId === owner
  const paused = (message = pausedMessage) =>
    update({
      status: 'paused',
      imageUrl: null,
      error: message,
      images,
      total: checkpoint?.total ?? 0,
    })

  const flushReceipts = async (owner: number, run: AbortController) => {
    const receipts = await dependencies.receipts(owner)
    for (const receipt of receipts.slice(0, 16)) {
      if (!active(run, owner)) return
      try {
        await dependencies.acknowledge(receipt.id, receipt.device, run.signal)
        if (!active(run, owner)) return
        await dependencies.receipts(owner, undefined, receipt.id)
      } catch {
        // Remains durable for a later foreground attempt; expiry is the fallback.
        return
      }
    }
  }

  const hydrate = async (
    record: ImageBatchCheckpoint,
    run: AbortController
  ) => {
    const history = await dependencies.history(record.ownerId)
    if (!active(run, record.ownerId)) return
    clearImages()
    images = record.completedIds.flatMap((id) => {
      const item = history.find((item) => item.generationId === id)
      return item ? [{ ...item, imageUrl: URL.createObjectURL(item.blob) }] : []
    })
  }

  const collect = async (
    record: ImageBatchCheckpoint,
    run: AbortController
  ) => {
    const id = record.pendingId
    if (!id) return record
    // A browser may crash after committing history and before recording the
    // receipt. Reuse the local committed blob, never regenerate that image.
    const history = await dependencies.history(record.ownerId)
    if (!active(run, record.ownerId)) return record
    const existing = history.find((item) => item.generationId === id)
    if (existing) {
      if (!images.some((item) => item.generationId === id)) {
        images = [
          ...images,
          { ...existing, imageUrl: URL.createObjectURL(existing.blob) },
        ]
      }
      const next = {
        ...record,
        completedIds: [...new Set([...record.completedIds, id])],
        pendingId: undefined,
      }
      await dependencies.receipts(record.ownerId, {
        id,
        device: record.device,
        createdAt: Date.now(),
      })
      if (!active(run, record.ownerId)) return record
      await dependencies.save(next, record.ownerId)
      if (!active(run, record.ownerId)) return next
      checkpoint = next
      await flushReceipts(record.ownerId, run)
      return next
    }
    const response = await dependencies.receive(id, record.device, run.signal)
    if (!active(run, record.ownerId)) return record
    const blob = createImageBlob(response.data?.[0]?.b64_json ?? '')
    const dimensions = await decodePngDimensions(blob)
    if (!active(run, record.ownerId)) return record
    const expected = imageAspectMetadata[record.aspect]
    if (
      dimensions.width !== expected.width ||
      dimensions.height !== expected.height
    ) {
      throw new Error('Image dimensions did not match the requested size.')
    }
    const image: GeneratedImage = {
      lineage: record.lineage,
      ...dimensions,
      aspect: record.aspect,
      blob,
      generationId: id,
      imageUrl: URL.createObjectURL(blob),
      size: expected.size,
    }
    const old = images.find((item) => item.generationId === id)
    if (old) revokeImageObjectUrl(old.imageUrl)
    images = [...images.filter((item) => item.generationId !== id), image]
    update({
      status: 'generating',
      aspect: record.aspect,
      imageUrl: null,
      error: null,
      images,
      total: record.total,
    })
    // Receipt is forbidden until the browser's IndexedDB transaction succeeds.
    const saved = await currentSuccess?.(image, record.prompt)
    if (!active(run, record.ownerId)) return record
    if (saved !== true) {
      throw new Error(
        'The image is still available on the server because browser history could not be written.'
      )
    }
    const next = {
      ...record,
      completedIds: [...new Set([...record.completedIds, id])],
      pendingId: undefined,
    }
    await dependencies.receipts(record.ownerId, {
      id,
      device: record.device,
      createdAt: Date.now(),
    })
    if (!active(run, record.ownerId)) return record
    await dependencies.save(next, record.ownerId)
    if (!active(run, record.ownerId)) return next
    checkpoint = next
    await flushReceipts(record.ownerId, run)
    return next
  }

  const runBatch = async (
    sendRemaining: boolean,
    run: AbortController,
    owner: number,
    explicitResume = false
  ) => {
    let record = checkpoint
    if (!record) return false
    while (active(run, owner)) {
      if (!dependencies.visible()) {
        paused()
        return false
      }
      update({
        status: 'generating',
        aspect: record.aspect,
        imageUrl: null,
        error: null,
        images,
        total: record.total,
      })
      if (record.pendingId) {
        try {
          record = await collect(record, run)
        } catch (error) {
          const canResolve =
            error instanceof ImageTaskError &&
            (error.state === 'not_started' ||
              error.state === 'failed' ||
              (record.ended &&
                (error.state === 'expired' || error.state === 'received')))
          if (!canResolve || (!explicitResume && !record.ended)) throw error
          if (!active(run, owner)) return false
          record = { ...record, pendingId: undefined }
          await dependencies.save(record, owner)
          if (!active(run, owner)) return false
          checkpoint = record
        }
        explicitResume = false
        if (!active(run, owner)) return false
      }
      if (record.ended || record.completedIds.length >= record.total) {
        const last = images.at(-1)
        await dependencies.save(null, owner)
        if (!active(run, owner)) return false
        checkpoint = null
        update(
          last
            ? {
                status: 'success',
                imageUrl: last.imageUrl,
                error: null,
                generatedImage: last,
                images,
                total: record.total,
              }
            : initial
        )
        return true
      }
      if (!sendRemaining || !dependencies.visible()) {
        paused()
        return false
      }
      if (record.fundingRevision !== getScope().fundingRevision) {
        throw new Error(
          'Billing settings changed. No further image request was sent.'
        )
      }
      const pendingId = dependencies.newTaskId()
      record = { ...record, pendingId }
      await dependencies.save(record, owner)
      if (!active(run, owner)) return false
      checkpoint = record
      if (!dependencies.visible()) {
        paused()
        return false
      }
      await dependencies.submit(
        pendingId,
        record.device,
        record.prompt,
        record.aspect,
        record.fundingRevision,
        run.signal,
        record.reference,
        record.lineage?.parentId
          ? record.lineage.context.slice(0, -1)
          : undefined
      )
      // The next iteration only receives this task. A lost acknowledgement
      // leaves pendingId intact; neither restore nor Continue resubmits it.
    }
    return false
  }

  const perform = async (
    work: (run: AbortController, owner: number) => Promise<boolean>
  ) => {
    const owner = getScope().ownerId
    if (controller || owner === null || !dependencies.visible() || disposed) {
      return false
    }
    const run = new AbortController()
    controller = run
    try {
      return await dependencies.lock(owner, async () => {
        if (!active(run, owner)) return false
        await flushReceipts(owner, run)
        if (!active(run, owner)) return false
        return work(run, owner)
      })
    } catch (error) {
      if (active(run, owner)) {
        const allowed = new Set([
          imageContextError,
          'Browser task storage is unavailable. No image request was sent.',
          'An image batch is active in another tab.',
          'The image is still available on the server because browser history could not be written.',
          'Billing settings changed. No further image request was sent.',
          'Image dimensions did not match the requested size.',
        ])
        let message =
          'Image task status could not be confirmed. No new image was requested.'
        if (error instanceof ImageTaskError) {
          if (error.state === 'not_started') {
            message =
              'This image was not started. Continue will submit it; no generation fee was charged.'
          }
          if (error.state === 'failed') {
            message =
              'This image failed. Continue will make a new generation attempt.'
          }
          if (error.state === 'expired') {
            message =
              'The private image copy has expired. End this batch to start a new one.'
          }
        } else if (error instanceof Error && allowed.has(error.message)) {
          message = error.message
        }
        if (checkpoint) paused(message)
        else {
          update({
            status: 'error',
            imageUrl: null,
            error: message,
            images,
            total: 0,
          })
        }
      }
      return false
    } finally {
      if (controller === run) controller = null
      if (endAfterStop && dependencies.visible() && !disposed) {
        endAfterStop = false
        recoverAfterStop = false
        void endBatch()
      } else if (recoverAfterStop && dependencies.visible() && !disposed) {
        recoverAfterStop = false
        void recover()
      }
    }
  }

  const recover = () => {
    if (controller?.signal.aborted) {
      recoverAfterStop = true
      return Promise.resolve(false)
    }
    return perform(async (run, owner) => {
      const record = await dependencies.load(owner)
      if (!active(run, owner) || !record) return false
      checkpoint = record
      await hydrate(record, run)
      if (!active(run, owner)) return false
      paused()
      return runBatch(false, run, owner)
    })
  }

  const stopWaiting = () => {
    if (!controller) return
    controller.abort()
    // Keep the local lock until the in-flight storage transaction settles.
    if (checkpoint) paused()
  }

  const endBatch = () => {
    const owner = getScope().ownerId
    if (owner === null) return Promise.resolve(false)
    try {
      dependencies.markEnded(owner)
    } catch {
      stopWaiting()
      paused('Browser task storage is unavailable. No image request was sent.')
      return Promise.resolve(false)
    }
    if (controller) {
      endAfterStop = true
      stopWaiting()
      return Promise.resolve(false)
    }
    return perform(async (run, owner) => {
      const record = await dependencies.load(owner)
      if (!active(run, owner) || !record) return false
      checkpoint = { ...record, ended: true }
      await dependencies.save(checkpoint, owner)
      if (!active(run, owner)) return false
      await hydrate(checkpoint, run)
      return runBatch(false, run, owner)
    })
  }

  return {
    activate: () => {
      disposed = false
    },
    getState: () => state,
    setSuccessHandler: (handler: ImageGenerationSuccessHandler | undefined) => {
      currentSuccess = handler
    },
    generate: (
      prompt: string,
      aspect: ImageAspect,
      reference?: ImageReferences,
      total = 1,
      source?: ImageEditSource
    ) =>
      perform(async (run, owner) => {
        if (
          !Number.isInteger(total) ||
          total < 1 ||
          total > MAX_IMAGE_BATCH_COUNT
        ) {
          return false
        }
        const previous = await dependencies.load(owner)
        if (!active(run, owner)) return false
        if (previous) {
          checkpoint = previous
          await hydrate(previous, run)
          paused()
          return false
        }
        if (source && !referenceImageFiles(reference).length) {
          throw new Error(imageContextError)
        }
        const lineage = createImageLineage(
          prompt,
          aspect,
          crypto.randomUUID(),
          source
        )
        clearImages()
        checkpoint = {
          lineage,
          version: 1,
          ownerId: owner,
          device: dependencies.device(),
          prompt,
          aspect,
          total,
          completedIds: [],
          fundingRevision: getScope().fundingRevision,
          reference,
        }
        await dependencies.save(checkpoint, owner)
        return runBatch(true, run, owner)
      }),
    recover,
    resume: () =>
      perform(async (run, owner) => {
        const record = await dependencies.load(owner)
        if (!active(run, owner) || !record) return false
        checkpoint = record
        await hydrate(record, run)
        return runBatch(true, run, owner, true)
      }),
    endBatch,
    stopWaiting,
    invalidateCurrentImage: () => {
      stopWaiting()
      clearImages()
      update(initial)
    },
    removeImage: (id: string) => {
      if (controller) return
      const found = images.find((image) => image.generationId === id)
      if (found) revokeImageObjectUrl(found.imageUrl)
      images = images.filter((image) => image.generationId !== id)
      update({ ...state, images })
    },
    dispose: () => {
      disposed = true
      controller?.abort()
      clearImages()
    },
  }
}
