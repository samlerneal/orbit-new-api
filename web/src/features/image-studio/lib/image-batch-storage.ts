import {
  isStudioImageModel,
  type StudioImageModel,
} from '@/lib/image-studio-models'

import {
  imageAspectMetadata,
  MAX_IMAGE_BATCH_COUNT,
  type ImageAspect,
  type ImageBatchDraft,
} from '../types'
import { isImageLineage, type ImageLineage } from './image-edit-context'
import {
  referenceImageFiles,
  normalizeImageReferences,
  validReferenceFiles,
  type ImageReferences,
} from './image-references'

export type ImageBatchCheckpoint = {
  version: 1
  protocol?: 2
  model?: StudioImageModel
  ownerId: number
  device: string
  prompt: string
  aspect: ImageAspect
  total: number
  completedIds: string[]
  pendingId?: string
  fundingRevision: string
  reference?: ImageReferences
  ended?: boolean
  lineage?: ImageLineage
  pauseReason?: 'paused' | 'interrupted'
  draft?: ImageBatchDraft
  draftChanged?: boolean
}

export type ImageTaskReceipt = {
  id: string
  device: string
  createdAt: number
}

// A synchronous, content-free intent survives immediate page teardown. It is
// removed only after the corresponding IndexedDB checkpoint is deleted.
export function markImageBatchEnded(ownerId: number): void {
  localStorage.setItem(`orbit-image-batch-ended:${ownerId}`, '1')
}

export function markImageBatchPaused(
  ownerId: number,
  reason: 'paused' | 'interrupted'
): void {
  localStorage.setItem(`orbit-image-batch-pause:${ownerId}`, reason)
}

export function clearImageBatchPause(ownerId: number): void {
  localStorage.removeItem(`orbit-image-batch-pause:${ownerId}`)
}

const devicePattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const taskPattern =
  /^[0-9]{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

function validDraft(draft: ImageBatchDraft): boolean {
  return (
    isStudioImageModel(draft.model) &&
    typeof draft.prompt === 'string' &&
    [...draft.prompt].length <= 100_000 &&
    Object.hasOwn(imageAspectMetadata, draft.aspect) &&
    Number.isSafeInteger(draft.total) &&
    draft.total >= 0 &&
    (draft.quantity === undefined ||
      (typeof draft.quantity === 'string' && draft.quantity.length <= 32)) &&
    (draft.reference === undefined ||
      validReferenceFiles(referenceImageFiles(draft.reference))) &&
    (draft.source === undefined ||
      (isImageLineage(draft.source) &&
        typeof draft.source.parentId === 'string' &&
        referenceImageFiles(draft.reference).length > 0))
  )
}

// References and prompts are retained only in this browser, never in server job
// metadata. A write must commit before any potentially paid request is sent.
async function batchDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let blocked = false
    const request = indexedDB.open('orbit-image-batches-v1', 2)
    request.onupgradeneeded = () => {
      for (const name of ['batches', 'receipts']) {
        if (!request.result.objectStoreNames.contains(name)) {
          request.result.createObjectStore(name, { keyPath: 'ownerId' })
        }
      }
    }
    request.onerror = () => reject(request.error)
    request.onblocked = () => {
      blocked = true
      reject(
        new Error(
          'Browser task storage is unavailable. No image request was sent.'
        )
      )
    }
    request.onsuccess = () => {
      if (blocked) request.result.close()
      else resolve(request.result)
    }
  })
}

export async function loadImageBatch(
  ownerId: number
): Promise<ImageBatchCheckpoint | null> {
  const database = await batchDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction('batches', 'readonly')
      const request = transaction.objectStore('batches').get(ownerId)
      transaction.oncomplete = () => {
        const stored = request.result as ImageBatchCheckpoint | undefined
        const record = stored
          ? {
              ...stored,
              reference: normalizeImageReferences(stored.reference),
              draft: stored.draft
                ? {
                    ...stored.draft,
                    reference: normalizeImageReferences(stored.draft.reference),
                  }
                : undefined,
            }
          : undefined
        if (
          record &&
          (record.version !== 1 ||
            (record.protocol !== undefined && record.protocol !== 2) ||
            (record.model !== undefined && !isStudioImageModel(record.model)) ||
            (record.pauseReason !== undefined &&
              !['paused', 'interrupted'].includes(record.pauseReason)) ||
            (record.draft !== undefined && !validDraft(record.draft)) ||
            (record.lineage !== undefined && !isImageLineage(record.lineage)) ||
            (record.lineage !== undefined &&
              (record.lineage.context.at(-1)?.prompt !== record.prompt ||
                record.lineage.context.at(-1)?.aspect !== record.aspect)) ||
            (record.lineage?.parentId !== undefined && !record.reference) ||
            record.ownerId !== ownerId ||
            !devicePattern.test(record.device) ||
            typeof record.prompt !== 'string' ||
            [...record.prompt].length > 4000 ||
            !Object.hasOwn(imageAspectMetadata, record.aspect) ||
            !Number.isInteger(record.total) ||
            record.total < 1 ||
            record.total > MAX_IMAGE_BATCH_COUNT ||
            !Array.isArray(record.completedIds) ||
            record.completedIds.length > record.total ||
            record.completedIds.some((id) => !taskPattern.test(id)) ||
            (record.pendingId !== undefined &&
              !taskPattern.test(record.pendingId)) ||
            typeof record.fundingRevision !== 'string' ||
            (record.reference !== undefined &&
              !validReferenceFiles(referenceImageFiles(record.reference))))
        ) {
          reject(new Error('Invalid browser image task'))
          return
        }
        const pause = localStorage.getItem(`orbit-image-batch-pause:${ownerId}`)
        if (record && (pause === 'paused' || pause === 'interrupted')) {
          record.pauseReason = pause
        }
        resolve(
          record && localStorage.getItem(`orbit-image-batch-ended:${ownerId}`)
            ? { ...record, ended: true }
            : (record ?? null)
        )
      }
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    database.close()
  }
}

export async function saveImageBatch(
  record: ImageBatchCheckpoint | null,
  ownerId: number
): Promise<void> {
  const database = await batchDatabase()
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('batches', 'readwrite')
      const store = transaction.objectStore('batches')
      if (record) {
        store.put({
          ...record,
          reference: normalizeImageReferences(record.reference),
          draft: record.draft
            ? {
                ...record.draft,
                reference: normalizeImageReferences(record.draft.reference),
              }
            : undefined,
        })
      } else store.delete(ownerId)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    if (!record) {
      localStorage.removeItem(`orbit-image-batch-ended:${ownerId}`)
      clearImageBatchPause(ownerId)
    }
  } finally {
    database.close()
  }
}

export function imageBrowserDevice(): string {
  const key = 'orbit-image-device:v1'
  const stored = localStorage.getItem(key)
  if (stored && devicePattern.test(stored)) return stored
  const id = crypto.randomUUID()
  localStorage.setItem(key, id)
  return id
}

// Receipts outlive a finished batch so a dropped acknowledgement can be retried
// without submitting another generation or delaying the next user action.
export async function imageTaskReceipts(
  ownerId: number,
  add?: ImageTaskReceipt,
  removeId?: string
): Promise<ImageTaskReceipt[]> {
  const database = await batchDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(
        'receipts',
        add || removeId ? 'readwrite' : 'readonly'
      )
      const store = transaction.objectStore('receipts')
      const request = store.get(ownerId)
      let items: ImageTaskReceipt[] = []
      request.onsuccess = () => {
        const stored = request.result?.items
        items = (Array.isArray(stored) ? stored : []).filter(
          (item: ImageTaskReceipt) =>
            item &&
            taskPattern.test(item.id) &&
            devicePattern.test(item.device) &&
            Number.isFinite(item.createdAt) &&
            item.createdAt > Date.now() - 72 * 60 * 60 * 1000 &&
            item.id !== removeId
        )
        if (add && !items.some((item) => item.id === add.id)) items.push(add)
        if (add || removeId) store.put({ ownerId, items })
      }
      transaction.oncomplete = () => resolve(items)
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    database.close()
  }
}
