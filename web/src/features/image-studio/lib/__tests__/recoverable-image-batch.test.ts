import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { deflateSync } from 'node:zlib'

import type { ImageTaskStatus } from '../../task-api'
import type {
  GeneratedImage,
  ImageAspect,
  ImageGenerationResponse,
} from '../../types'
import type { ImageBatchCheckpoint } from '../image-batch-storage'
import { imageEditSource } from '../image-edit-context'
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
function pngBase64(width: number, height: number) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width * 4 + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')
}
const png = pngBase64(1024, 1024)
const result: ImageGenerationResponse = {
  data: [{ b64_json: png }],
  delivery_token: 'receipt-proof',
}
const originalBitmap = globalThis.createImageBitmap
before(() => {
  globalThis.createImageBitmap = async (blob) => {
    const bytes = await (blob as Blob).slice(0, 33).arrayBuffer()
    const header = new DataView(bytes)
    return {
      width: header.getUint32(16),
      height: header.getUint32(20),
      close() {},
    } as ImageBitmap
  }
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
function status(id: string, state: ImageTaskStatus['state']): ImageTaskStatus {
  return { id, state, has_result: false, expires_at: 0 }
}
function fixture() {
  let record: ImageBatchCheckpoint | null = null
  let owner = 7
  let visible = true
  let pauseReason: 'paused' | 'interrupted' | undefined
  let serial = 0
  let history: ImageHistoryItem[] = []
  const events: string[] = []
  const delivered = new Set<string>()
  const dependencies: typeof imageBatchDependencies = {
    ...imageBatchDependencies,
    load: async () =>
      record
        ? {
            ...structuredClone(record),
            pauseReason: pauseReason ?? record.pauseReason,
          }
        : null,
    save: async (value) => {
      record = value ? structuredClone(value) : null
    },
    markPaused: (_owner, reason) => {
      pauseReason = reason
    },
    clearPause: () => {
      pauseReason = undefined
    },
    history: async (_owner, includePending) =>
      history.filter((item) => includePending || !item.deliveryPending),
    stage: async (image) => {
      events.push(`stage:${image.generationId}`)
      history = [...history, image]
    },
    settleHistory: async (_owner, id, received) => {
      events.push(`settle:${id}:${received}`)
      history = history.flatMap((item) => {
        if (item.generationId !== id) return [item]
        return received ? [{ ...item, deliveryPending: false }] : []
      })
    },
    device: () => 'fixture-device',
    visible: () => visible,
    lock: async (_owner, work) => work(),
    newTaskId: () => `task-${++serial}`,
    submit: async (id) => {
      events.push(`submit:${id}`)
    },
    receive: async (id) => {
      events.push(`receive:${id}`)
      return result
    },
    acknowledge: async (id, _device, proof) => {
      assert.equal(proof, 'receipt-proof')
      events.push(`receipt:${id}`)
      delivered.add(id)
      return status(id, 'received')
    },
    cancel: async (id) => {
      events.push(`cancel:${id}`)
      return status(id, delivered.has(id) ? 'received' : 'cancelled')
    },
    lease: (id) => {
      events.push(`lease:${id}`)
      return () => events.push(`lease-stop:${id}`)
    },
  }
  const saveImage = async (image: GeneratedImage) => {
    events.push(`display:${image.generationId}`)
    return true
  }
  return {
    dependencies,
    events,
    saveImage,
    delivered,
    get record() {
      return record
    },
    get history() {
      return history.filter((item) => !item.deliveryPending)
    },
    get staged() {
      return history
    },
    scope: () => ({ ownerId: owner, fundingRevision: '0' }),
    setVisible: (value: boolean) => {
      visible = value
    },
    setOwner: (value: number) => {
      owner = value
    },
    setRecord: (value: ImageBatchCheckpoint) => {
      record = structuredClone(value)
    },
  }
}

test('delivery stages decoded bytes before receipt and displays only confirmed images', async () => {
  const f = fixture()
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  assert.equal(await batch.generate('fixture', 'square', undefined, 2), true)
  assert.equal(f.history.length, 2)
  for (const id of ['task-1', 'task-2']) {
    assert.ok(
      f.events.indexOf(`stage:${id}`) < f.events.indexOf(`receipt:${id}`)
    )
    assert.ok(
      f.events.indexOf(`receipt:${id}`) < f.events.indexOf(`display:${id}`)
    )
  }
  assert.equal(f.record, null)
  batch.dispose()
})

test('new canvas delivery accepts only exact pixels before confirming billing', async () => {
  const presets: [ImageAspect, number, number][] = [
    ['landscape_4_3', 1024, 768],
    ['portrait_3_4', 768, 1024],
    ['landscape_16_9', 1280, 720],
    ['portrait_9_16', 720, 1280],
  ]
  for (const [aspect, width, height] of presets) {
    for (const exact of [false, true]) {
      const f = fixture()
      f.dependencies.receive = async () => ({
        ...result,
        data: [
          {
            b64_json: pngBase64(
              width * (exact ? 1 : 2),
              height * (exact ? 1 : 2)
            ),
          },
        ],
      })
      const batch = createRecoverableImageBatch(
        f.scope,
        () => {},
        f.saveImage,
        f.dependencies
      )
      assert.equal(await batch.generate('New canvas', aspect), exact)
      assert.equal(f.delivered.size, exact ? 1 : 0)
      assert.equal(f.history.length, exact ? 1 : 0)
      if (exact) {
        assert.equal(f.history[0].aspect, aspect)
        assert.equal(f.history[0].width, width)
        assert.equal(f.history[0].height, height)
      }
      batch.dispose()
    }
  }
})

test('immediate pause cancels the in-flight image and Continue starts a new attempt', async () => {
  const f = fixture()
  const began = deferred<void>()
  const late = deferred<ImageGenerationResponse>()
  f.dependencies.receive = async () => {
    began.resolve()
    return late.promise
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  const running = batch.generate('fixture', 'square', undefined, 5)
  await began.promise
  batch.pause()
  assert.equal(batch.getState().status, 'paused')
  assert.equal(batch.getState().pauseReason, 'paused')
  late.resolve(result)
  assert.equal(await running, false)
  assert.equal(f.history.length, 0)
  assert.equal(
    f.events.some((event) => event.startsWith('receipt:')),
    false
  )
  f.dependencies.receive = async () => result
  assert.equal(await batch.resume(), true)
  assert.equal(f.history.length, 5)
  assert.equal(
    f.history.some((image) => image.generationId === 'task-1'),
    false
  )
  batch.dispose()
})

test('slow cancellation disables Continue without blocking edits or automatically resending', async () => {
  const f = fixture()
  const began = deferred<void>()
  const cancellation = deferred<ImageTaskStatus>()
  f.dependencies.receive = async (_id, _device, signal) => {
    began.resolve()
    return new Promise((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => reject(new DOMException('Aborted', 'AbortError')),
        { once: true }
      )
    })
  }
  f.dependencies.cancel = async (id) => {
    f.events.push(`cancel:${id}`)
    return cancellation.promise
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  const running = batch.generate('Original prompt', 'square', undefined, 3)
  await began.promise
  batch.pause()
  assert.equal(batch.getState().status, 'paused')
  assert.equal(batch.getState().settling, true)
  assert.equal(await batch.resume(), false)
  await batch.updateDraft({
    model: 'gpt-image-2',
    prompt: 'Edited while cancelling',
    aspect: 'square',
    total: 1,
    reference: [],
  })
  assert.equal(f.record?.draft?.prompt, 'Edited while cancelling')
  assert.equal(f.record?.draft?.reference, undefined)
  cancellation.resolve(status('task-1', 'cancelled'))
  await running
  assert.equal(batch.getState().settling, false)
  assert.deepEqual(
    f.events.filter((event) => event.startsWith('submit:')),
    ['submit:task-1']
  )
  f.dependencies.receive = async () => result
  assert.equal(await batch.resume(), true)
  assert.deepEqual(
    f.events.filter((event) => event.startsWith('submit:')),
    ['submit:task-1', 'submit:task-2']
  )
  assert.equal(f.history.length, 1)
  batch.dispose()
})

test('background interrupts image two and reopening never fetches or generates an old result', async () => {
  const f = fixture()
  const began = deferred<void>()
  const pending = deferred<ImageGenerationResponse>()
  f.dependencies.receive = async (id) => {
    f.events.push(`receive:${id}`)
    if (id === 'task-2') {
      began.resolve()
      return pending.promise
    }
    return result
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  const running = batch.generate('fixture', 'square', undefined, 3)
  await began.promise
  f.setVisible(false)
  batch.stopWaiting()
  pending.resolve(result)
  await running
  batch.dispose()
  f.setVisible(true)
  const before = f.events.filter((e) => /^(receive|submit):/.test(e)).length
  const restored = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await restored.recover()
  assert.equal(restored.getState().pauseReason, 'interrupted')
  assert.equal(restored.getState().images.length, 1)
  assert.equal(
    f.events.filter((e) => /^(receive|submit):/.test(e)).length,
    before
  )
  assert.equal(await restored.resume(), true)
  assert.equal(f.history.length, 3)
  assert.equal(
    f.history.some((image) => image.generationId === 'task-2'),
    false
  )
  restored.dispose()
})

test('cancel wins during local staging: late storage is removed and no receipt is sent', async () => {
  const f = fixture()
  const staged = deferred<void>()
  const finish = deferred<void>()
  const stage = f.dependencies.stage
  f.dependencies.stage = async (item) => {
    staged.resolve()
    await finish.promise
    await stage(item)
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  const running = batch.generate('fixture', 'square')
  await staged.promise
  batch.pause()
  finish.resolve()
  await running
  assert.equal(f.staged.length, 0)
  assert.equal(
    f.events.some((event) => event.startsWith('receipt:')),
    false
  )
  batch.dispose()
})

test('receipt wins but response is lost: DELETE preserves staged image without another receipt', async () => {
  const f = fixture()
  f.dependencies.acknowledge = async (id) => {
    f.events.push(`receipt:${id}`)
    f.delivered.add(id)
    throw new Error('lost receipt response')
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await batch.generate('fixture', 'square')
  assert.equal(f.history.length, 1)
  await batch.recover()
  assert.equal(f.history.length, 1)
  assert.equal(
    f.events.filter((event) => event.startsWith('receipt:')).length,
    1
  )
  assert.equal(
    f.events.filter((event) => event.startsWith('submit:')).length,
    1
  )
  assert.equal(await batch.resume(), true)
  assert.equal(
    f.events.filter((event) => event.startsWith('submit:')).length,
    1
  )
  batch.dispose()
})

test('unconfirmed cancellation blocks a new attempt until explicit reconciliation succeeds', async () => {
  const f = fixture()
  f.dependencies.submit = async (id) => {
    f.events.push(`submit:${id}`)
    throw new Error('POST response lost')
  }
  f.dependencies.cancel = async () => {
    throw new Error('offline')
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await batch.generate('fixture', 'square')
  await batch.resume()
  assert.equal(
    f.events.filter((event) => event.startsWith('submit:')).length,
    1
  )
  assert.equal(f.record?.pendingId, 'task-1')
  f.dependencies.cancel = async (id) => status(id, 'cancelled')
  f.dependencies.submit = async (id) => {
    f.events.push(`submit:${id}`)
  }
  assert.equal(await batch.resume(), true)
  assert.equal(f.history.length, 1)
  batch.dispose()
})

test('received image survives failed local promotion and restores without receiving or regenerating', async () => {
  const f = fixture()
  const settle = f.dependencies.settleHistory
  let storageUnavailable = true
  f.dependencies.settleHistory = async (...args) => {
    if (storageUnavailable) throw new Error('storage unavailable after receipt')
    return settle(...args)
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await batch.generate('fixture', 'square')
  assert.equal(f.delivered.has('task-1'), true)
  assert.equal(f.history.length, 0)
  assert.equal(f.staged.length, 1)
  assert.equal(f.record?.pendingId, 'task-1')
  batch.dispose()
  storageUnavailable = false
  const restored = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await restored.recover()
  assert.equal(f.history.length, 1)
  assert.equal(restored.getState().images.length, 1)
  assert.equal(
    f.events.filter((event) => event.startsWith('receipt:')).length,
    1
  )
  assert.equal(
    f.events.filter((event) => event.startsWith('submit:')).length,
    1
  )
  assert.equal(
    f.events.filter((event) => event.startsWith('receive:')).length,
    1
  )
  restored.dispose()
})

test('pause and draft edits during a winning receipt promotion survive without sending the next image', async () => {
  const f = fixture()
  const started = deferred<void>()
  const finish = deferred<void>()
  const settle = f.dependencies.settleHistory
  f.dependencies.settleHistory = async (...args) => {
    started.resolve()
    await finish.promise
    return settle(...args)
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  const running = batch.generate('fixture', 'square', undefined, 5)
  await started.promise
  batch.pause()
  await batch.updateDraft({
    model: 'gpt-image-2',
    prompt: 'edited while cancelling',
    aspect: 'portrait',
    total: 2,
  })
  finish.resolve()
  await running
  assert.equal(f.history.length, 1)
  assert.equal(f.record?.pauseReason, 'paused')
  assert.equal(f.record?.draft?.prompt, 'edited while cancelling')
  assert.equal(
    f.events.filter((event) => event.startsWith('submit:')).length,
    1
  )
  assert.equal(batch.getState().status, 'paused')
  batch.dispose()
})

test('paused draft preserves multiple references and branch; edited quantity starts a new round in same series', async () => {
  const f = fixture()
  const file = new File([Buffer.from(png, 'base64')], 'base.png', {
    type: 'image/png',
  })
  const second = new File([Buffer.from(png, 'base64')], 'style.png', {
    type: 'image/png',
  })
  const source = imageEditSource(
    { id: 'original', ownerId: 7, prompt: 'red logo', aspect: 'square' },
    7
  )
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    async (image) => {
      const saved = await f.saveImage(image)
      f.setVisible(false)
      return saved
    },
    f.dependencies
  )
  await batch.generate(
    'blue sky',
    'square',
    [file, second],
    5,
    source,
    'gpt-image-2.6-sunburst'
  )
  const series = f.record?.lineage?.seriesId
  f.setVisible(true)
  await batch.recover()
  assert.equal(batch.getState().draft?.source?.parentId, 'original')
  const restoredReferences = batch.getState().draft?.reference
  assert.ok(Array.isArray(restoredReferences))
  assert.equal(restoredReferences.length, 2)
  assert.equal(batch.getState().draft?.model, 'gpt-image-2.6-sunburst')
  await batch.updateDraft({
    model: 'gpt-image-2.5-flare',
    prompt: 'green sky',
    aspect: 'square',
    total: 2,
    reference: [file, second],
    source,
  })
  batch.setSuccessHandler(f.saveImage)
  assert.equal(await batch.resume(), true)
  assert.equal(f.history.length, 3)
  assert.deepEqual(f.history.map((image) => image.model).sort(), [
    'gpt-image-2.5-flare',
    'gpt-image-2.5-flare',
    'gpt-image-2.6-sunburst',
  ])
  assert.ok(f.history.every((image) => image.lineage?.seriesId === series))
  assert.deepEqual(
    f.history.at(-1)?.lineage?.context.map((turn) => turn.prompt),
    ['red logo', 'green sky']
  )
  batch.dispose()
})

test('history quota failure cancels without receipt or displaying uncommitted image', async () => {
  const f = fixture()
  f.dependencies.stage = async () => {
    throw new Error('QuotaExceededError')
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  assert.equal(await batch.generate('fixture', 'square'), false)
  assert.equal(f.history.length, 0)
  assert.equal(
    f.events.some((event) => event.startsWith('receipt:')),
    false
  )
  assert.ok(f.events.includes('cancel:task-1'))
  batch.dispose()
})

test('switching accounts cannot stage, receipt or display the previous account result', async () => {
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
  assert.equal(f.staged.length, 0)
  assert.equal(
    f.events.some((event) => event.startsWith('receipt:')),
    false
  )
  batch.dispose()
})

test('legacy paid ready image migrates once without cancellation, new generation, or new receipt billing', async () => {
  const f = fixture()
  f.setRecord({
    version: 1,
    ownerId: 7,
    device: 'fixture-device',
    prompt: 'old paid image',
    aspect: 'square',
    total: 2,
    completedIds: [],
    pendingId: 'legacy-task',
    fundingRevision: '0',
  })
  f.dependencies.legacyStatus = async (id) => ({
    ...status(id, 'ready'),
    has_result: true,
    protocol: 0,
  })
  f.dependencies.legacyReceive = async (id) => {
    f.events.push(`legacy-result:${id}`)
    return { data: result.data }
  }
  f.dependencies.legacyAcknowledge = async (id) => {
    f.events.push(`legacy-receipt:${id}`)
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await batch.recover()
  assert.equal(f.history.length, 1)
  assert.equal(f.record?.protocol, 2)
  assert.deepEqual(f.record?.completedIds, ['legacy-task'])
  assert.equal(batch.getState().status, 'paused')
  assert.equal(
    f.events.some((event) => /^(submit|cancel|receipt):/.test(event)),
    false
  )
  await batch.recover()
  assert.equal(
    f.events.filter((event) => event.startsWith('legacy-result:')).length,
    1
  )
  assert.equal(await batch.resume(), true)
  assert.equal(f.history.length, 2)
  assert.equal(
    f.events.filter((event) => event.startsWith('submit:')).length,
    1
  )
  batch.dispose()
})

test('protocol-2 task cannot be received through legacy migration even if local marker is missing', async () => {
  const f = fixture()
  f.setRecord({
    version: 1,
    ownerId: 7,
    device: 'fixture-device',
    prompt: 'new task',
    aspect: 'square',
    total: 1,
    completedIds: [],
    pendingId: 'task-0',
    fundingRevision: '0',
  })
  f.dependencies.legacyStatus = async (id) => ({
    ...status(id, 'ready'),
    has_result: true,
    protocol: 2,
  })
  f.dependencies.legacyReceive = async () => {
    throw new Error('must not download an interrupted new result')
  }
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    f.saveImage,
    f.dependencies
  )
  await batch.recover()
  assert.equal(f.history.length, 0)
  assert.equal(f.record?.pendingId, undefined)
  assert.equal(f.record?.protocol, 2)
  assert.ok(f.events.includes('cancel:task-0'))
  batch.dispose()
})

test('terminal legacy tasks release the old pending identifier without pretending to refund or generating automatically', async () => {
  for (const terminal of [
    'failed',
    'not_started',
    'expired',
    'received',
  ] as const) {
    const f = fixture()
    f.setRecord({
      version: 1,
      ownerId: 7,
      device: 'fixture-device',
      prompt: 'old draft',
      aspect: 'square',
      total: 1,
      completedIds: [],
      pendingId: 'legacy-task',
      fundingRevision: '0',
    })
    f.dependencies.legacyStatus = async (id) => ({
      ...status(id, terminal),
      protocol: 0,
    })
    const batch = createRecoverableImageBatch(
      f.scope,
      () => {},
      f.saveImage,
      f.dependencies
    )
    await batch.recover()
    assert.equal(f.record?.pendingId, undefined)
    assert.equal(f.record?.protocol, 2)
    assert.equal(batch.getState().draft?.prompt, 'old draft')
    assert.equal(f.events.length, 0)
    assert.equal(await batch.resume(), true)
    assert.equal(f.history.length, 1)
    batch.dispose()
  }
})

test('failed paused-draft persistence cannot silently resume the older stored draft', async () => {
  const f = fixture()
  const batch = createRecoverableImageBatch(
    f.scope,
    () => {},
    async (image) => {
      const saved = await f.saveImage(image)
      f.setVisible(false)
      return saved
    },
    f.dependencies
  )
  await batch.generate('original', 'square', undefined, 3)
  f.setVisible(true)
  await batch.recover()
  const save = f.dependencies.save
  let fail = true
  f.dependencies.save = async (record, owner) => {
    if (fail && record?.draft) throw new Error('quota')
    await save(record, owner)
  }
  const draft = {
    model: 'gpt-image-2' as const,
    prompt: 'edited',
    aspect: 'square' as const,
    total: 1,
  }
  await batch.updateDraft(draft)
  assert.equal(batch.getState().draft?.prompt, 'edited')
  assert.equal(await batch.resume(), false)
  assert.equal(
    f.events.filter((event) => event.startsWith('submit:')).length,
    1
  )
  fail = false
  await batch.updateDraft(draft)
  batch.setSuccessHandler(f.saveImage)
  assert.equal(await batch.resume(), true)
  assert.equal(f.history.at(-1)?.prompt, 'edited')
  batch.dispose()
})
