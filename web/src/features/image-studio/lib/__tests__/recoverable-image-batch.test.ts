import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { deflateSync } from 'node:zlib'

import { ImageTaskError } from '../../task-api'
import type { GeneratedImage, ImageGenerationResponse } from '../../types'
import type {
  ImageBatchCheckpoint,
  ImageTaskReceipt,
} from '../image-batch-storage'
import { imageEditSource, type ImageContextTurn } from '../image-edit-context'
import type { ImageHistoryItem } from '../image-history'
import {
  createRecoverableImageBatch,
  imageBatchDependencies,
} from '../recoverable-image-batch'

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}
function chunk(type: string, bytes: Uint8Array) {
  const output = Buffer.alloc(bytes.length + 12)
  output.writeUInt32BE(bytes.length)
  output.write(type, 4)
  output.set(bytes, 8)
  output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4)
  return output
}
const header = Buffer.alloc(13)
header.writeUInt32BE(1024)
header.writeUInt32BE(1024, 4)
header[8] = 8
header[9] = 6
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', header),
  chunk('IDAT', deflateSync(Buffer.alloc((1024 * 4 + 1) * 1024))),
  chunk('IEND', Buffer.alloc(0)),
]).toString('base64')
const result: ImageGenerationResponse = { data: [{ b64_json: png }] }
const originalBitmap = globalThis.createImageBitmap
before(() => {
  globalThis.createImageBitmap = async () =>
    ({ width: 1024, height: 1024, close() {} }) as ImageBitmap
})
after(() => {
  globalThis.createImageBitmap = originalBitmap
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fixture() {
  let record: ImageBatchCheckpoint | null = null
  let owner = 7
  let visible = true
  let savingWorks = true
  let ended = false
  const events: string[] = []
  const history: ImageHistoryItem[] = []
  let receipts: ImageTaskReceipt[] = []
  const dependencies: typeof imageBatchDependencies = {
    ...imageBatchDependencies,
    load: async () =>
      record
        ? { ...structuredClone(record), ended: record.ended || ended }
        : null,
    markEnded: () => {
      ended = true
    },
    save: async (value) => {
      record = value ? structuredClone(value) : null
      if (!value) ended = false
    },
    history: async () => history,
    device: () => 'fixture-browser',
    visible: () => visible,
    lock: async (_owner, work) => work(),
    newTaskId: () =>
      `task-${events.filter((e) => e.startsWith('submit:')).length + 1}`,
    submit: async (id) => {
      events.push(`submit:${id}`)
    },
    receive: async (id) => {
      events.push(`receive:${id}`)
      return result
    },
    acknowledge: async (id) => {
      events.push(`receipt:${id}`)
    },
    receipts: async (_owner, add, remove) => {
      receipts = receipts.filter((item) => item.id !== remove)
      if (add && !receipts.some((item) => item.id === add.id)) {
        receipts.push(add)
      }
      return receipts
    },
  }
  const saveImage = async (image: GeneratedImage, prompt: string) => {
    if (!savingWorks) return false
    events.push(`history:${image.generationId}`)
    if (!history.some((item) => item.generationId === image.generationId)) {
      history.push({
        ...image,
        id: image.generationId,
        ownerId: owner,
        prompt,
        createdAt: 1,
        model: 'gpt-image-2',
      })
    }
    return true
  }
  return {
    dependencies,
    events,
    saveImage,
    history,
    get record() {
      return record
    },
    get receipts() {
      return receipts
    },
    scope: () => ({ ownerId: owner, fundingRevision: '0' }),
    setVisible: (value: boolean) => {
      visible = value
    },
    setOwner: (value: number) => {
      owner = value
    },
    setSaving: (value: boolean) => {
      savingWorks = value
    },
  }
}

test('restored editing batch keeps its selected branch and gives sibling results identical ancestry', async () => {
  const f = fixture()
  const file = new File([Buffer.from(png, 'base64')], 'reference.png', {
    type: 'image/png',
  })
  const source = imageEditSource(
    {
      id: 'selected-old-version',
      ownerId: 7,
      prompt: 'red logo',
      aspect: 'square',
    },
    7
  )
  const contexts: Array<ImageContextTurn[] | undefined> = []
  f.dependencies.submit = async (
    id,
    _device,
    _prompt,
    _aspect,
    _revision,
    _signal,
    reference,
    context
  ) => {
    assert.equal(
      Array.isArray(reference) ? reference[0]?.size : reference?.size,
      file.size
    )
    contexts.push(context)
    f.events.push(`submit:${id}`)
  }
  const first = createRecoverableImageBatch(
    f.scope,
    () => undefined,
    async (image, prompt) => {
      const saved = await f.saveImage(image, prompt)
      f.setVisible(false)
      return saved
    },
    f.dependencies
  )
  assert.equal(
    await first.generate('blue sky', 'square', file, 2, source),
    false
  )
  assert.equal(f.history.length, 1)
  assert.equal(f.record?.lineage?.parentId, 'selected-old-version')
  first.dispose()
  f.setVisible(true)
  const restored = createRecoverableImageBatch(
    f.scope,
    () => undefined,
    f.saveImage,
    f.dependencies
  )
  await restored.recover()
  assert.equal(contexts.length, 1)
  assert.equal(await restored.resume(), true)
  assert.deepEqual(contexts, [source.context, source.context])
  assert.equal(f.history.length, 2)
  assert.deepEqual(f.history[0]?.lineage, f.history[1]?.lineage)
  assert.deepEqual(
    f.history[0]?.lineage?.context.map((turn) => turn.prompt),
    ['red logo', 'blue sky']
  )
  const firstResult = f.history[0]
  assert.ok(firstResult)
  const child = imageEditSource(firstResult, 7)
  assert.deepEqual(
    child.context.map((turn) => turn.prompt),
    ['red logo', 'blue sky']
  )
  restored.dispose()
})

test('background during image two restores its result but never submits image three until Continue', async () => {
  const f = fixture()
  const second = deferred<void>()
  f.dependencies.receive = async (id, _device, signal) => {
    f.events.push(`receive:${id}`)
    if (id === 'task-2') {
      second.resolve()
      return new Promise((_resolve, reject) =>
        signal.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        )
      )
    }
    return result
  }
  const first = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  const running = first.generate('fixture', 'square', undefined, 3)
  await second.promise
  f.setVisible(false)
  first.stopWaiting()
  assert.equal(await running, false)
  assert.equal(f.record?.pendingId, 'task-2')
  assert.deepEqual(f.record?.completedIds, ['task-1'])
  first.dispose()
  f.setVisible(true)
  f.dependencies.receive = async (id) => {
    f.events.push(`receive:${id}`)
    return result
  }
  const restored = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await restored.recover()
  assert.equal(restored.getState().status, 'paused')
  assert.equal(restored.getState().images.length, 2)
  assert.equal(f.events.filter((e) => e.startsWith('submit:')).length, 2)
  assert.equal(await restored.resume(), true)
  assert.equal(restored.getState().status, 'success')
  assert.equal(f.history.length, 3)
  assert.equal(f.record, null)
  assert.deepEqual(
    f.events.filter((e) => e.startsWith('submit:')),
    ['submit:task-1', 'submit:task-2', 'submit:task-3']
  )
  for (const id of ['task-1', 'task-2', 'task-3']) {
    assert.ok(
      f.events.indexOf(`history:${id}`) < f.events.indexOf(`receipt:${id}`)
    )
  }
  restored.dispose()
})

test('lost submit response is recovered by reading the same task, never repeating the paid POST', async () => {
  const f = fixture()
  f.dependencies.submit = async (id) => {
    f.events.push(`submit:${id}`)
    throw new TypeError('network dropped')
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  assert.equal(await batch.generate('fixture', 'square'), false)
  assert.equal(await batch.recover(), true)
  assert.equal(f.events.filter((e) => e.startsWith('submit:')).length, 1)
  assert.equal(f.history.length, 1)
  batch.dispose()
})

test('failed browser history write does not acknowledge deletion or advance the batch', async () => {
  const f = fixture()
  f.setSaving(false)
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  assert.equal(await batch.generate('fixture', 'square', undefined, 2), false)
  assert.equal(f.events.filter((e) => e.startsWith('receipt:')).length, 0)
  assert.equal(f.events.filter((e) => e.startsWith('submit:')).length, 1)
  assert.equal(f.record?.pendingId, 'task-1')
  f.setSaving(true)
  await batch.recover()
  assert.equal(f.history.length, 1)
  assert.equal(f.events.filter((e) => e.startsWith('submit:')).length, 1)
  assert.equal(batch.getState().status, 'paused')
  batch.dispose()
})

test('ending the batch still receives its started image but does not send the rest', async () => {
  const f = fixture()
  f.dependencies.submit = async (id) => {
    f.events.push(`submit:${id}`)
    throw new TypeError('offline')
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await batch.generate('fixture', 'square', undefined, 5)
  assert.equal(await batch.endBatch(), true)
  assert.equal(f.history.length, 1)
  assert.equal(f.events.filter((e) => e.startsWith('submit:')).length, 1)
  assert.equal(f.record, null)
  batch.dispose()
})

test('ending then immediately closing persists the end intent before an in-flight result arrives', async () => {
  const f = fixture()
  const began = deferred<void>()
  f.dependencies.receive = async (_id, _device, signal) => {
    began.resolve()
    return new Promise((_resolve, reject) =>
      signal.addEventListener(
        'abort',
        () => reject(new DOMException('Aborted', 'AbortError')),
        { once: true }
      )
    )
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  const running = batch.generate('fixture', 'square', undefined, 5)
  await began.promise
  void batch.endBatch()
  f.setVisible(false)
  batch.dispose()
  await running
  f.setVisible(true)
  f.dependencies.receive = async () => result
  const restored = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  assert.equal(await restored.recover(), true)
  assert.equal(f.history.length, 1)
  assert.equal(
    f.events.filter((event) => event.startsWith('submit:')).length,
    1
  )
  assert.equal(f.record, null)
  assert.equal(restored.getState().status, 'success')
  restored.dispose()
})

test('switching accounts while receiving cannot display or acknowledge the previous account image', async () => {
  const f = fixture()
  const pending = deferred<ImageGenerationResponse>()
  const began = deferred<void>()
  f.dependencies.receive = async () => {
    began.resolve()
    return pending.promise
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  const running = batch.generate('private fixture', 'square')
  await began.promise
  f.setOwner(9)
  pending.resolve(result)
  await running
  assert.equal(f.history.length, 0)
  assert.equal(f.events.filter((e) => e.startsWith('receipt:')).length, 0)
  batch.dispose()
})

test('an unsubmitted identifier requires explicit Continue and does not strand the batch', async () => {
  const f = fixture()
  f.dependencies.submit = async (id) => {
    f.events.push(`submit:${id}`)
    throw new TypeError('request did not arrive')
  }
  f.dependencies.receive = async () => {
    throw new ImageTaskError('not_started')
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await batch.generate('fixture', 'square')
  await batch.recover()
  assert.equal(f.events.filter((e) => e.startsWith('submit:')).length, 1)
  f.dependencies.submit = async (id) => {
    f.events.push(`submit:${id}`)
  }
  f.dependencies.receive = async (id) => {
    if (id === 'task-1') throw new ImageTaskError('not_started')
    return result
  }
  assert.equal(await batch.resume(), true)
  assert.equal(f.history.length, 1)
  assert.deepEqual(
    f.events.filter((e) => e.startsWith('submit:')),
    ['submit:task-1', 'submit:task-2']
  )
  batch.dispose()
})

test('a failed task is not automatically retried; ending it can release an empty batch', async () => {
  const f = fixture()
  f.dependencies.receive = async () => {
    throw new ImageTaskError('failed')
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await batch.generate('fixture', 'square', undefined, 5)
  assert.equal(f.events.filter((e) => e.startsWith('submit:')).length, 1)
  assert.equal(await batch.endBatch(), true)
  assert.equal(f.record, null)
  assert.equal(f.history.length, 0)
  batch.dispose()
})

test('a committed history image recovers when the local batch checkpoint write was interrupted', async () => {
  const f = fixture()
  let rejectCheckpoint = true
  const save = f.dependencies.save
  f.dependencies.save = async (record, owner) => {
    if (record?.completedIds.length && rejectCheckpoint) {
      throw new Error('storage transaction interrupted')
    }
    return save(record, owner)
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await batch.generate('fixture', 'square')
  assert.equal(f.history.length, 1)
  assert.equal(f.record?.pendingId, 'task-1')
  rejectCheckpoint = false
  f.dependencies.receive = async () => {
    throw new Error('must not download or regenerate a locally committed image')
  }
  assert.equal(await batch.recover(), true)
  assert.equal(f.history.length, 1)
  assert.equal(f.events.filter((e) => e.startsWith('submit:')).length, 1)
  assert.equal(f.record, null)
  batch.dispose()
})

test('a lost receipt remains durable after batch completion and is retried without generation', async () => {
  const f = fixture()
  f.dependencies.acknowledge = async () => {
    throw new Error('receipt response lost')
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  assert.equal(await batch.generate('fixture', 'square'), true)
  assert.equal(f.record, null)
  assert.equal(f.receipts.length, 1)
  batch.dispose()
  f.dependencies.acknowledge = async (id) => {
    f.events.push(`receipt:${id}`)
  }
  const restored = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await restored.recover()
  assert.equal(f.receipts.length, 0)
  assert.equal(f.events.filter((e) => e.startsWith('submit:')).length, 1)
  assert.equal(f.history.length, 1)
  restored.dispose()
})

test('render state remains bound to the image owner before account-change effects can run', async () => {
  const f = fixture()
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await batch.generate('fixture', 'square')
  assert.equal(batch.getState().ownerId, 7)
  f.setOwner(9)
  assert.notEqual(batch.getState().ownerId, f.scope().ownerId)
  batch.dispose()
})
