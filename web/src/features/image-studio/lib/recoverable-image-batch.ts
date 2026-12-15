import {
  LEGACY_IMAGE_MODEL,
  isStudioImageModel,
  type StudioImageModel,
} from '@/lib/image-studio-models'

import type { ImageGenerationSuccessHandler } from '../hooks/use-image-generation'
import {
  acknowledgeImageTask,
  acknowledgeLegacyImageTask,
  legacyImageTaskStatus,
  cancelImageTask,
  receiveImageTask,
  renewImageTaskLease,
  submitImageTask,
  type ImageTaskStatus,
} from '../task-api'
import {
  imageAspectMetadata,
  MAX_IMAGE_BATCH_COUNT,
  type GeneratedImage,
  type ImageAspect,
  type ImageBatchDraft,
  type ImageGenerationState,
} from '../types'
import {
  clearImageBatchPause,
  imageBrowserDevice,
  loadImageBatch,
  markImageBatchPaused,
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
import {
  loadImageHistory,
  saveImageHistoryItem,
  settleImageHistoryDelivery,
} from './image-history'
import {
  normalizeImageReferences,
  referenceImageFiles,
  type ImageReferences,
} from './image-references'

export type ImageBatchScope = {
  ownerId: number | null
  fundingRevision: string
}
const initial: ImageGenerationState = {
  status: 'idle',
  imageUrl: null,
  error: null,
  images: [],
  total: 0,
}
const storageError =
  'Browser task storage is unavailable. No image request was sent.'
const uncertainError =
  'Image task status could not be confirmed. No new image was requested.'

export const imageBatchDependencies = {
  load: loadImageBatch,
  save: saveImageBatch,
  markPaused: markImageBatchPaused,
  clearPause: clearImageBatchPause,
  history: loadImageHistory,
  stage: saveImageHistoryItem,
  settleHistory: settleImageHistoryDelivery,
  device: imageBrowserDevice,
  submit: submitImageTask,
  receive: receiveImageTask,
  acknowledge: acknowledgeImageTask,
  cancel: cancelImageTask,
  legacyStatus: legacyImageTaskStatus,
  legacyReceive: (id: string, device: string, signal: AbortSignal) =>
    receiveImageTask(id, device, signal, 0),
  legacyAcknowledge: acknowledgeLegacyImageTask,
  visible: () => document.visibilityState === 'visible',
  newTaskId: () => `${Date.now()}-${crypto.randomUUID()}`,
  lease: (
    id: string,
    device: string,
    signal: AbortSignal,
    onLost: () => void
  ) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    const renew = async () => {
      if (signal.aborted || stopped) return
      try {
        await renewImageTaskLease(id, device, signal)
        if (!signal.aborted && !stopped) timer = setTimeout(renew, 10_000)
      } catch {
        if (!signal.aborted && !stopped) onLost()
      }
    }
    timer = setTimeout(renew, 10_000)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  },
  lock: async <T>(ownerId: number, work: () => Promise<T>) => {
    if (!navigator.locks) throw new Error(storageError)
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

function batchDraft(record: ImageBatchCheckpoint): ImageBatchDraft {
  return (
    record.draft ?? {
      model: record.model ?? LEGACY_IMAGE_MODEL,
      prompt: record.prompt,
      aspect: record.aspect,
      total: record.total,
      reference: record.reference,
      source: record.lineage?.parentId
        ? {
            ...record.lineage,
            parentId: record.lineage.parentId,
            context: record.lineage.context.slice(0, -1),
          }
        : undefined,
    }
  )
}

/** Drafts survive interruption; undelivered attempts never resume implicitly. */
export function createRecoverableImageBatch(
  getScope: () => ImageBatchScope,
  publish: (state: ImageGenerationState) => void,
  success?: ImageGenerationSuccessHandler,
  dependencies = imageBatchDependencies
) {
  let checkpoint: ImageBatchCheckpoint | null = null
  let images: GeneratedImage[] = []
  let controller: AbortController | null = null
  let cancellation: Promise<ImageTaskStatus> | null = null
  let state = initial
  let currentSuccess = success
  let disposed = false
  let recoverAfterStop = false
  let restored = false
  let saveQueue = Promise.resolve()
  const save = (record: ImageBatchCheckpoint | null, owner: number) => {
    const next = saveQueue
      .catch(() => undefined)
      .then(() => dependencies.save(record, owner))
    saveQueue = next
    return next
  }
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
  const paused = (error = '') =>
    update({
      status: 'paused',
      imageUrl: null,
      error,
      images,
      total: checkpoint?.total ?? 0,
      draft: checkpoint ? batchDraft(checkpoint) : undefined,
      pauseReason: checkpoint?.pauseReason ?? 'paused',
      restored,
      completed: checkpoint?.completedIds.length ?? 0,
      settling: controller !== null,
    })

  const hydrate = async (record: ImageBatchCheckpoint) => {
    const history = await dependencies.history(record.ownerId)
    if (getScope().ownerId !== record.ownerId || disposed) return
    clearImages()
    images = record.completedIds.flatMap((id) => {
      const item = history.find((item) => item.generationId === id)
      return item ? [{ ...item, imageUrl: URL.createObjectURL(item.blob) }] : []
    })
  }

  const completeDelivery = async (record: ImageBatchCheckpoint, id: string) => {
    cancellation = null
    await dependencies.settleHistory(record.ownerId, id, true)
    const history = await dependencies.history(record.ownerId)
    const item = history.find((item) => item.generationId === id)
    if (!item) throw new Error(storageError)
    const latest =
      checkpoint?.pendingId === id && checkpoint.ownerId === record.ownerId
        ? checkpoint
        : record
    const next = {
      ...latest,
      completedIds: [...new Set([...latest.completedIds, id])],
      pendingId: undefined,
    }
    cancellation = null
    checkpoint = next
    await save(next, record.ownerId)
    if (getScope().ownerId !== record.ownerId || disposed) return
    const image = { ...item, imageUrl: URL.createObjectURL(item.blob) }
    const old = images.find((candidate) => candidate.generationId === id)
    if (old) revokeImageObjectUrl(old.imageUrl)
    images = [
      ...images.filter((candidate) => candidate.generationId !== id),
      image,
    ]
    // History already committed; this callback only refreshes the visible gallery.
    await currentSuccess?.(image, item.prompt)
  }

  const resolvePending = async () => {
    const record = checkpoint
    if (!record?.pendingId) return
    const id = record.pendingId
    if (record.protocol !== 2) {
      const signal = new AbortController().signal
      const task = await dependencies.legacyStatus(id, record.device, signal)
      if (task.id !== id) throw new Error(uncertainError)
      if (task.protocol !== 2) {
        if (
          (task.state === 'ready' || task.state === 'uncertain') &&
          task.has_result
        ) {
          const existing = (await dependencies.history(record.ownerId)).find(
            (item) => item.generationId === id
          )
          if (!existing) {
            const response = await dependencies.legacyReceive(
              id,
              record.device,
              signal
            )
            const blob = createImageBlob(response.data?.[0]?.b64_json ?? '')
            const dimensions = await decodePngDimensions(blob)
            const expected = imageAspectMetadata[record.aspect]
            if (
              dimensions.width !== expected.width ||
              dimensions.height !== expected.height ||
              getScope().ownerId !== record.ownerId
            ) {
              throw new Error(uncertainError)
            }
            await dependencies.stage({
              ...dimensions,
              lineage: record.lineage,
              aspect: record.aspect,
              blob,
              generationId: id,
              id: `image-${id}`,
              ownerId: record.ownerId,
              prompt: record.prompt,
              model: record.model ?? LEGACY_IMAGE_MODEL,
              size: expected.size,
              createdAt: Date.now(),
            })
          }
          await completeDelivery(record, id)
          // Legacy receipt only removes a copy already charged by the old relay.
          await dependencies
            .legacyAcknowledge(id, record.device, signal)
            .catch(() => undefined)
        } else if (task.state === 'received') {
          const existing = (await dependencies.history(record.ownerId)).some(
            (item) => item.generationId === id
          )
          if (existing) await completeDelivery(record, id)
          else checkpoint = { ...record, pendingId: undefined }
        } else if (['failed', 'not_started', 'expired'].includes(task.state)) {
          checkpoint = { ...record, pendingId: undefined }
        } else throw new Error(uncertainError)
        checkpoint = { ...(checkpoint ?? record), protocol: 2 }
        await save(checkpoint, record.ownerId)
        return
      }
      // A protocol-2 server task never takes the legacy image-receive branch.
      checkpoint = { ...record, protocol: 2 }
    }
    const result = await (cancellation ??
      dependencies.cancel(id, record.device, new AbortController().signal))
    cancellation = null
    if (result.id !== id || !['received', 'cancelled'].includes(result.state)) {
      throw new Error(uncertainError)
    }
    if (result.state === 'received') {
      await completeDelivery(checkpoint ?? record, id)
    } else {
      await dependencies.settleHistory(record.ownerId, id, false)
      checkpoint = { ...(checkpoint ?? record), pendingId: undefined }
      await save(checkpoint, record.ownerId)
    }
  }

  const stopWaiting = (reason: 'paused' | 'interrupted' = 'interrupted') => {
    if (!checkpoint || state.status !== 'generating') return
    try {
      dependencies.markPaused(checkpoint.ownerId, reason)
    } catch {
      /* The server lease still expires if local storage fails. */
    }
    checkpoint = { ...checkpoint, pauseReason: reason }
    restored = false
    controller?.abort()
    paused()
    if (checkpoint.pendingId && !cancellation) {
      cancellation = dependencies.cancel(
        checkpoint.pendingId,
        checkpoint.device,
        new AbortController().signal
      )
      void cancellation.catch(() => undefined)
    }
    void save(checkpoint, checkpoint.ownerId).catch(() => undefined)
  }

  const collect = async (
    record: ImageBatchCheckpoint,
    run: AbortController
  ) => {
    const id = record.pendingId
    if (!id) return
    const stopLease = dependencies.lease(id, record.device, run.signal, () =>
      stopWaiting()
    )
    try {
      const response = await dependencies.receive(id, record.device, run.signal)
      if (!active(run, record.ownerId)) return
      if (
        typeof response.delivery_token !== 'string' ||
        !response.delivery_token ||
        response.delivery_token.length > 256
      ) {
        throw new Error(uncertainError)
      }
      const blob = createImageBlob(response.data?.[0]?.b64_json ?? '')
      const dimensions = await decodePngDimensions(blob)
      if (!active(run, record.ownerId)) return
      const expected = imageAspectMetadata[record.aspect]
      if (
        dimensions.width !== expected.width ||
        dimensions.height !== expected.height
      ) {
        throw new Error('Image dimensions did not match the requested size.')
      }
      // Hidden staging protects cancellation races and receipt-response loss.
      await dependencies.stage({
        ...dimensions,
        lineage: record.lineage,
        aspect: record.aspect,
        blob,
        generationId: id,
        id: `image-${id}`,
        ownerId: record.ownerId,
        prompt: record.prompt,
        model: record.model ?? LEGACY_IMAGE_MODEL,
        size: expected.size,
        createdAt: Date.now(),
        deliveryPending: true,
      })
      if (!active(run, record.ownerId)) return
      if (!dependencies.visible()) {
        stopWaiting()
        return
      }
      const receipt = await dependencies.acknowledge(
        id,
        record.device,
        response.delivery_token,
        run.signal
      )
      if (receipt.id !== id || receipt.state !== 'received') {
        throw new Error(uncertainError)
      }
      await completeDelivery(checkpoint ?? record, id)
    } finally {
      stopLease()
    }
  }

  const runBatch = async (run: AbortController, owner: number) => {
    while (checkpoint && active(run, owner)) {
      if (!dependencies.visible()) {
        stopWaiting()
        return false
      }
      const record = checkpoint
      if (record.completedIds.length >= record.total) {
        const last = images.at(-1)
        await save(null, owner)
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
      if (record.fundingRevision !== getScope().fundingRevision) {
        throw new Error(
          'Billing settings changed. No further image request was sent.'
        )
      }
      update({
        status: 'generating',
        aspect: record.aspect,
        imageUrl: null,
        error: null,
        images,
        total: record.total,
        completed: record.completedIds.length,
      })
      const pendingId = dependencies.newTaskId()
      checkpoint = { ...record, pendingId, pauseReason: undefined }
      await save(checkpoint, owner)
      if (!active(run, owner)) return false
      if (!dependencies.visible()) {
        stopWaiting()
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
          : undefined,
        record.model ?? LEGACY_IMAGE_MODEL
      )
      if (!active(run, owner)) return false
      await collect(checkpoint, run)
      if (!active(run, owner)) return false
      if (!dependencies.visible()) {
        stopWaiting()
        return false
      }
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
    if (state.status === 'paused') update({ ...state, settling: true })
    try {
      return await dependencies.lock(owner, async () => {
        if (!active(run, owner)) return false
        try {
          return await work(run, owner)
        } finally {
          // A history write may have outlived abort; settle it before releasing the lock.
          if (checkpoint?.pendingId && getScope().ownerId === owner) {
            try {
              await resolvePending()
            } catch {
              cancellation = null
            }
          }
          if (checkpoint && (run.signal.aborted || state.status === 'paused')) {
            paused(state.error ?? '')
          }
        }
      })
    } catch (error) {
      if (active(run, owner)) {
        const allowed = new Set([
          imageContextError,
          storageError,
          'An image batch is active in another tab.',
          'Billing settings changed. No further image request was sent.',
          'Image dimensions did not match the requested size.',
        ])
        const message =
          error instanceof Error && allowed.has(error.message)
            ? error.message
            : uncertainError
        if (checkpoint) {
          checkpoint = { ...checkpoint, pauseReason: 'interrupted' }
          await save(checkpoint, owner).catch(() => undefined)
          paused(message)
        } else {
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
      if (state.status === 'paused') paused(state.error)
      if (recoverAfterStop && dependencies.visible() && !disposed) {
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
      await saveQueue
      const record = await dependencies.load(owner)
      if (!active(run, owner) || !record) return false
      checkpoint = {
        ...record,
        pauseReason: record.pauseReason ?? 'interrupted',
      }
      restored = true
      paused()
      await resolvePending()
      if (!active(run, owner) || !checkpoint) return false
      await hydrate(checkpoint)
      paused()
      return false
    })
  }

  const generate = (
    prompt: string,
    aspect: ImageAspect,
    reference?: ImageReferences,
    total = 1,
    source?: ImageEditSource,
    model: StudioImageModel = LEGACY_IMAGE_MODEL
  ) =>
    perform(async (run, owner) => {
      if (
        !Number.isInteger(total) ||
        total < 1 ||
        total > MAX_IMAGE_BATCH_COUNT
      ) {
        return false
      }
      await saveQueue
      const previous = await dependencies.load(owner)
      if (!active(run, owner)) return false
      checkpoint = previous
      await resolvePending()
      if (!active(run, owner)) return false
      if (source && !referenceImageFiles(reference).length) {
        throw new Error(imageContextError)
      }
      const lineage = createImageLineage(
        prompt,
        aspect,
        previous?.lineage?.seriesId ?? crypto.randomUUID(),
        source
      )
      clearImages()
      checkpoint = {
        lineage,
        version: 1,
        protocol: 2,
        model,
        ownerId: owner,
        device: dependencies.device(),
        prompt,
        aspect,
        total,
        completedIds: [],
        fundingRevision: getScope().fundingRevision,
        reference: normalizeImageReferences(reference),
      }
      restored = false
      dependencies.clearPause(owner)
      await save(checkpoint, owner)
      return runBatch(run, owner)
    })

  return {
    activate: () => {
      disposed = false
    },
    getState: () => state,
    setSuccessHandler: (handler: ImageGenerationSuccessHandler | undefined) => {
      currentSuccess = handler
    },
    generate,
    recover,
    resume: () =>
      perform(async (run, owner) => {
        await saveQueue
        const record = await dependencies.load(owner)
        if (!active(run, owner) || !record) return false
        checkpoint = record
        await resolvePending()
        if (!active(run, owner) || !checkpoint) return false
        if (checkpoint.draftChanged && checkpoint.draft) {
          const draft = checkpoint.draft
          if (
            !draft.prompt.trim() ||
            [...draft.prompt.trim()].length > 4000 ||
            !Number.isInteger(draft.total) ||
            draft.total < 1 ||
            draft.total > MAX_IMAGE_BATCH_COUNT ||
            !isStudioImageModel(draft.model)
          ) {
            paused()
            return false
          }
          const lineage = createImageLineage(
            draft.prompt,
            draft.aspect,
            checkpoint.lineage?.seriesId ?? crypto.randomUUID(),
            draft.source
          )
          checkpoint = {
            ...checkpoint,
            model: draft.model,
            prompt: draft.prompt,
            aspect: draft.aspect,
            total: draft.total,
            reference: normalizeImageReferences(draft.reference),
            lineage,
            completedIds: [],
            draft: undefined,
            draftChanged: false,
            fundingRevision: getScope().fundingRevision,
          }
        }
        checkpoint = { ...checkpoint, protocol: 2, pauseReason: undefined }
        restored = false
        dependencies.clearPause(owner)
        await save(checkpoint, owner)
        await hydrate(checkpoint)
        return runBatch(run, owner)
      }),
    updateDraft: (draft: ImageBatchDraft) => {
      if (!checkpoint || state.status !== 'paused') return Promise.resolve()
      checkpoint = {
        ...checkpoint,
        draft: {
          ...draft,
          reference: normalizeImageReferences(draft.reference),
        },
        draftChanged: true,
      }
      return save(checkpoint, checkpoint.ownerId).catch(() => {
        // Preserve the edited in-memory draft. The failed queue blocks resume
        // before it can read an older checkpoint or submit a paid request.
        paused(storageError)
      })
    },
    pause: () => stopWaiting('paused'),
    endBatch: () => {
      stopWaiting('paused')
      return Promise.resolve(false)
    },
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
      stopWaiting()
      disposed = true
      controller?.abort()
      clearImages()
    },
  }
}
