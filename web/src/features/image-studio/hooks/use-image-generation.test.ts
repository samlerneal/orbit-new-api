import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import { deflateSync } from 'node:zlib'

import type {
  ImageAspect,
  ImageGenerationResponse,
  ImageGenerationState,
} from '../types'
import {
  createImageGenerationLifecycle,
  type ImageGenerationRequest,
} from './use-image-generation'

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Uint8Array) {
  const bytes = new Uint8Array(data.length + 12)
  new DataView(bytes.buffer).setUint32(0, data.length)
  bytes.set(
    [...type].map((character) => character.charCodeAt(0)),
    4
  )
  bytes.set(data, 8)
  new DataView(bytes.buffer).setUint32(
    8 + data.length,
    crc32(bytes.slice(4, 8 + data.length))
  )
  return bytes
}
function pngBase64(width: number, height: number) {
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header[8] = 8
  header[9] = 6
  const raw = new Uint8Array((width * 4 + 1) * height)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    Buffer.from(chunk('IHDR', header)),
    Buffer.from(chunk('IDAT', deflateSync(raw))),
    Buffer.from(chunk('IEND', new Uint8Array())),
  ]).toString('base64')
}
const squarePngBase64 = pngBase64(1024, 1024)
const portraitPngBase64 = pngBase64(1024, 1536)
const landscapePngBase64 = pngBase64(1536, 1024)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve
    reject = promiseReject
  })
  return { promise, reject, resolve }
}

const originalCreateImageBitmap = globalThis.createImageBitmap

afterEach(() => {
  mock.restoreAll()
  if (originalCreateImageBitmap === undefined) {
    delete (globalThis as { createImageBitmap?: typeof createImageBitmap })
      .createImageBitmap
  } else {
    globalThis.createImageBitmap = originalCreateImageBitmap
  }
})

beforeEach(() => {
  ;(
    globalThis as typeof globalThis & {
      createImageBitmap: typeof createImageBitmap
    }
  ).createImageBitmap = async (blob) => {
    const bytes = new Uint8Array(
      await (blob as Blob).slice(0, 33).arrayBuffer()
    )
    const view = new DataView(bytes.buffer)
    return {
      close: () => undefined,
      height: view.getUint32(20),
      width: view.getUint32(16),
    } as ImageBitmap
  }
})

describe('image generation request lifecycle', () => {
  test('reports browser decode failure after HTTP success without retaining content or retrying', async () => {
    let calls = 0
    const requestId = '202612100206079392782958268d9d6gjhr0EC9'
    globalThis.createImageBitmap = async () => {
      throw new DOMException('private image details', 'EncodingError')
    }
    const lifecycle = createImageGenerationLifecycle(
      async () => {
        calls += 1
        return {
          data: [{ b64_json: portraitPngBase64 }],
          diagnosticContext: { requestId, httpStatus: 200 },
        }
      },
      () => undefined
    )
    assert.equal(await lifecycle.generate('private prompt', 'portrait'), false)
    const state = lifecycle.getState()
    assert.equal(state.status, 'error')
    if (state.status !== 'error') return
    assert.deepEqual(state.diagnostic, {
      code: 'IMAGE_DECODE_FAILED',
      requestId,
      httpStatus: 200,
      errorName: 'EncodingError',
    })
    assert.equal(calls, 1)
    assert.equal(JSON.stringify(state).includes('private'), false)
    assert.equal(state.images.length, 0)
  })

  test('keeps data validation and dimensions failures distinct and clears diagnostics on success', async () => {
    const results = ['', squarePngBase64, portraitPngBase64]
    const lifecycle = createImageGenerationLifecycle(
      async () => ({ data: [{ b64_json: results.shift() }] }),
      () => undefined
    )
    for (const code of ['IMAGE_DATA_INVALID', 'IMAGE_SIZE_MISMATCH']) {
      await lifecycle.generate('fixture', 'portrait')
      const state = lifecycle.getState()
      assert.equal(state.status, 'error')
      if (state.status === 'error') assert.equal(state.diagnostic?.code, code)
    }
    assert.equal(await lifecycle.generate('fixture', 'portrait'), true)
    assert.equal('diagnostic' in lifecycle.getState(), false)
    lifecycle.dispose()
  })

  test('drops untrusted exception names and response identifiers from a display failure', async () => {
    mock.method(URL, 'createObjectURL', () => {
      throw { name: 'private exception name', message: 'private content' }
    })
    const lifecycle = createImageGenerationLifecycle(
      async () => ({
        data: [{ b64_json: squarePngBase64 }],
        diagnosticContext: { requestId: 'sk-private-secret', httpStatus: -1 },
      }),
      () => undefined
    )
    await lifecycle.generate('private prompt', 'square')
    const state = lifecycle.getState()
    assert.equal(state.status, 'error')
    if (state.status !== 'error') return
    assert.deepEqual(state.diagnostic, {
      code: 'IMAGE_DISPLAY_FAILED',
      requestId: undefined,
      httpStatus: undefined,
      errorName: 'UNKNOWN',
    })
    assert.equal(JSON.stringify(state).includes('private'), false)
  })

  test('runs a bounded batch sequentially with the original request and saves every image', async () => {
    const first = deferred<ImageGenerationResponse>()
    const saved: string[] = []
    let calls = 0
    let replacementCalls = 0
    const lifecycle = createImageGenerationLifecycle(
      async () => {
        calls += 1
        return calls === 1
          ? first.promise
          : { data: [{ b64_json: squarePngBase64 }] }
      },
      () => undefined,
      (image) => {
        saved.push(image.generationId)
      }
    )
    const result = lifecycle.generate('batch', 'square', undefined, 3)
    assert.equal(calls, 1)
    lifecycle.setRequestImage(async () => {
      replacementCalls += 1
      throw new Error('changed payer')
    })
    first.resolve({ data: [{ b64_json: squarePngBase64 }] })
    assert.equal(await result, true)
    assert.equal(calls, 3)
    assert.equal(replacementCalls, 0)
    assert.equal(new Set(saved).size, 3)
    assert.equal(lifecycle.getState().images.length, 3)
    lifecycle.dispose()
  })

  test('rejects invalid counts without requests and stops a batch on its first failure', async () => {
    let calls = 0
    const lifecycle = createImageGenerationLifecycle(
      async () => {
        calls += 1
        if (calls === 2) throw new Error('failed')
        return { data: [{ b64_json: squarePngBase64 }] }
      },
      () => undefined
    )
    for (const count of [0, -1, 1.5, 11, Number.NaN, Infinity]) {
      assert.equal(
        await lifecycle.generate('batch', 'square', undefined, count),
        false
      )
    }
    assert.equal(calls, 0)
    assert.equal(
      await lifecycle.generate('batch', 'square', undefined, 3),
      false
    )
    assert.equal(calls, 2)
    assert.equal(lifecycle.getState().status, 'error')
    assert.equal(lifecycle.getState().images.length, 1)
    lifecycle.dispose()
  })

  test('stopping or disposing a batch prevents all remaining requests', async () => {
    for (const action of ['stopWaiting', 'dispose'] as const) {
      const pending = deferred<ImageGenerationResponse>()
      let calls = 0
      const lifecycle = createImageGenerationLifecycle(
        () => {
          calls += 1
          return pending.promise
        },
        () => undefined
      )
      const result = lifecycle.generate('batch', 'square', undefined, 3)
      lifecycle[action]()
      pending.resolve({ data: [{ b64_json: squarePngBase64 }] })
      assert.equal(await result, false)
      assert.equal(calls, 1)
      assert.equal(lifecycle.getState().images.length, 0)
    }
  })

  test('stopping after a completed image preserves it and does not issue the third request', async () => {
    const pending = deferred<ImageGenerationResponse>()
    const secondStarted = deferred<void>()
    let calls = 0
    const lifecycle = createImageGenerationLifecycle(
      async () => {
        calls += 1
        if (calls === 2) {
          secondStarted.resolve()
          return pending.promise
        }
        return { data: [{ b64_json: squarePngBase64 }] }
      },
      () => undefined
    )
    const result = lifecycle.generate('partial stop', 'square', undefined, 3)
    await secondStarted.promise
    assert.equal(lifecycle.getState().images.length, 1)
    lifecycle.stopWaiting()
    pending.resolve({ data: [{ b64_json: squarePngBase64 }] })
    assert.equal(await result, false)
    assert.equal(calls, 2)
    assert.equal(lifecycle.getState().images.length, 1)
    lifecycle.dispose()
  })

  for (const previousOutcome of ['success', 'failure'] as const) {
    test(`keeps a replacement request active when a stopped request finishes with ${previousOutcome}`, async () => {
      const previous = deferred<ImageGenerationResponse>()
      const replacement = deferred<ImageGenerationResponse>()
      const requests: Array<{ prompt: string; signal: AbortSignal }> = []
      const completedPrompts: string[] = []
      const lifecycle = createImageGenerationLifecycle(
        (prompt, _aspect, signal) => {
          requests.push({ prompt, signal })
          return prompt === 'previous' ? previous.promise : replacement.promise
        },
        () => undefined,
        (_image, prompt) => completedPrompts.push(prompt)
      )

      const previousResult = lifecycle.generate('previous', 'square')
      lifecycle.stopWaiting()
      const replacementResult = lifecycle.generate('replacement', 'portrait')
      assert.equal(requests[0].signal.aborted, true)
      assert.equal(requests[1].signal.aborted, false)

      if (previousOutcome === 'success') {
        previous.resolve({ data: [{ b64_json: squarePngBase64 }] })
      } else {
        previous.reject(new DOMException('Request interrupted', 'AbortError'))
      }
      assert.equal(await previousResult, false)
      assert.equal(lifecycle.getState().status, 'generating')
      assert.deepEqual(completedPrompts, [])
      assert.equal(await lifecycle.generate('duplicate', 'square'), false)
      assert.deepEqual(
        requests.map((request) => request.prompt),
        ['previous', 'replacement']
      )
      assert.equal(requests[1].signal.aborted, false)

      replacement.resolve({ data: [{ b64_json: portraitPngBase64 }] })
      assert.equal(await replacementResult, true)
      assert.deepEqual(completedPrompts, ['replacement'])
      assert.equal(lifecycle.getState().images.length, 1)
      assert.equal(lifecycle.getState().images[0].aspect, 'portrait')
      lifecycle.dispose()
    })
  }

  test('accepts the maximum batch and releases only deleted images before final cleanup', async () => {
    let calls = 0
    const revoked: string[] = []
    mock.method(URL, 'createObjectURL', () => `blob:batch-${calls}`)
    mock.method(URL, 'revokeObjectURL', (url: string) => revoked.push(url))
    const reference = new File(['reference'], 'source.png', {
      type: 'image/png',
    })
    const lifecycle = createImageGenerationLifecycle(
      async (prompt, aspect, _signal, file) => {
        assert.equal(prompt, 'same instruction')
        assert.equal(aspect, 'square')
        assert.equal(file, reference)
        calls += 1
        return { data: [{ b64_json: squarePngBase64 }] }
      },
      () => undefined
    )
    assert.equal(
      await lifecycle.generate('same instruction', 'square', reference, 10),
      true
    )
    assert.equal(calls, 10)
    const first = lifecycle.getState().images[0]
    lifecycle.removeImage(first.generationId)
    assert.equal(lifecycle.getState().images.length, 9)
    assert.deepEqual(revoked, ['blob:batch-1'])
    lifecycle.dispose()
    assert.equal(revoked.length, 10)
    assert.equal(new Set(revoked).size, 10)
  })

  test('sends one request through repeated generate calls', async () => {
    const pending = deferred<ImageGenerationResponse>()
    let requests = 0
    const aspects: string[] = []
    const states: ImageGenerationState[] = []
    const lifecycle = createImageGenerationLifecycle(
      (_prompt, aspect) => {
        requests += 1
        aspects.push(aspect)
        return pending.promise
      },
      (state) => states.push(state)
    )

    void lifecycle.generate('first', 'landscape')
    void lifecycle.generate('second', 'portrait')
    assert.equal(requests, 1)
    assert.deepEqual(aspects, ['landscape'])
    assert.equal(lifecycle.getState().status, 'generating')

    pending.reject(new Error('fake failure'))
    await Promise.resolve()
    assert.equal(lifecycle.getState().status, 'error')
    assert.equal(requests, 1)
    assert.equal(states.length, 2)
  })

  test('does not retry after success, failure, or stopping the wait', async () => {
    const responses = [
      Promise.resolve({ data: [{ b64_json: squarePngBase64 }] }),
      Promise.reject(new Error('fake failure')),
      deferred<ImageGenerationResponse>(),
    ]
    let requests = 0
    mock.method(URL, 'createObjectURL', () => 'blob:generated')
    const lifecycle = createImageGenerationLifecycle(
      (_prompt, _aspect, signal) => {
        const response = responses[requests++]
        assert.ok(response)
        if ('promise' in response) return response.promise
        assert.equal(signal.aborted, false)
        return response
      },
      () => undefined
    )

    await lifecycle.generate('success', 'square')
    assert.equal(lifecycle.getState().status, 'success')
    assert.equal(lifecycle.getState().imageUrl, 'blob:generated')
    await lifecycle.generate('failure', 'square')
    assert.equal(lifecycle.getState().status, 'error')
    void lifecycle.generate('stop', 'square')
    lifecycle.stopWaiting()
    assert.equal(lifecycle.getState().status, 'error')
    assert.equal(requests, 3)
    const pending = responses[2]
    assert.ok('reject' in pending)
    pending.reject(new DOMException('aborted', 'AbortError'))
    await Promise.resolve()
    assert.equal(requests, 3)
  })

  test('rejects a valid PNG whose IHDR does not match the request snapshot', async () => {
    const mismatched = squarePngBase64
    mock.method(URL, 'createObjectURL', () => 'blob:unexpected')
    const lifecycle = createImageGenerationLifecycle(
      () => Promise.resolve({ data: [{ b64_json: mismatched }] }),
      () => undefined
    )
    await lifecycle.generate('fixture', 'landscape')
    assert.equal(lifecycle.getState().status, 'error')
  })

  test('accepts each native preset only when its PNG matches the request snapshot', async () => {
    const fixtures: Record<ImageAspect, string> = {
      landscape: landscapePngBase64,
      portrait: portraitPngBase64,
      square: squarePngBase64,
      xiaohongshu: pngBase64(1056, 1408),
      landscape_4_3: pngBase64(1024, 768),
      portrait_3_4: pngBase64(768, 1024),
      landscape_16_9: pngBase64(1280, 720),
      portrait_9_16: pngBase64(720, 1280),
    }
    mock.method(URL, 'createObjectURL', () => 'blob:generated')
    const lifecycle = createImageGenerationLifecycle(
      (_prompt, aspect) =>
        Promise.resolve({ data: [{ b64_json: fixtures[aspect] }] }),
      () => undefined
    )

    for (const aspect of [
      'square',
      'landscape',
      'portrait',
      'landscape_4_3',
      'portrait_3_4',
      'landscape_16_9',
      'portrait_9_16',
    ] as ImageAspect[]) {
      await lifecycle.generate('fixture', aspect)
      assert.equal(lifecycle.getState().status, 'success')
      assert.equal(lifecycle.getState().images[0].aspect, aspect)
    }
  })

  test('new canvases reject a valid image with the right ratio but wrong delivery pixels', async () => {
    for (const [aspect, width, height] of [
      ['landscape_4_3', 2048, 1536],
      ['portrait_3_4', 1536, 2048],
      ['landscape_16_9', 2560, 1440],
      ['portrait_9_16', 1440, 2560],
    ] as const) {
      const lifecycle = createImageGenerationLifecycle(
        () =>
          Promise.resolve({ data: [{ b64_json: pngBase64(width, height) }] }),
        () => undefined
      )
      assert.equal(
        await lifecycle.generate('fixture', aspect as ImageAspect),
        false
      )
      assert.equal(lifecycle.getState().status, 'error')
      assert.deepEqual(lifecycle.getState().images, [])
    }
  })

  test('persists only the single decoded blob from a successful response', async () => {
    const successfulImages: Array<{ generationId: string; prompt: string }> = []
    mock.method(URL, 'createObjectURL', () => 'blob:generated')
    mock.method(crypto, 'randomUUID', () => 'fixed-generation-id')
    const lifecycle = createImageGenerationLifecycle(
      (_prompt, aspect) =>
        Promise.resolve({
          data: [
            {
              b64_json:
                aspect === 'portrait' ? portraitPngBase64 : squarePngBase64,
            },
          ],
        }),
      () => undefined,
      (image, prompt) => {
        successfulImages.push({ generationId: image.generationId, prompt })
        assert.equal(image.blob.type, 'image/png')
        assert.equal(image.imageUrl, 'blob:generated')
      }
    )

    await lifecycle.generate('A local fixture', 'portrait')

    assert.deepEqual(successfulImages, [
      { generationId: 'fixed-generation-id', prompt: 'A local fixture' },
    ])
  })

  test('revokes replaced and disposed image object URLs', async () => {
    const revoked: string[] = []
    let created = 0
    mock.method(URL, 'createObjectURL', () => `blob:${++created}`)
    mock.method(URL, 'revokeObjectURL', (url: string) => revoked.push(url))
    const requestImage: ImageGenerationRequest = (_prompt, aspect) =>
      Promise.resolve({
        data: [
          {
            b64_json:
              aspect === 'landscape' ? landscapePngBase64 : squarePngBase64,
          },
        ],
      })
    const lifecycle = createImageGenerationLifecycle(
      requestImage,
      () => undefined
    )

    await lifecycle.generate('first', 'square')
    await lifecycle.generate('replacement', 'landscape')
    assert.deepEqual(revoked, ['blob:1'])
    lifecycle.dispose()
    assert.deepEqual(revoked, ['blob:1', 'blob:2'])
  })

  test('revokes the current URL exactly once when its owner becomes invalid', async () => {
    const revoked: string[] = []
    mock.method(URL, 'createObjectURL', () => 'blob:current')
    mock.method(URL, 'revokeObjectURL', (url: string) => revoked.push(url))
    const lifecycle = createImageGenerationLifecycle(
      () => Promise.resolve({ data: [{ b64_json: squarePngBase64 }] }),
      () => undefined
    )

    await lifecycle.generate('local fixture', 'square')
    lifecycle.invalidateCurrentImage()
    lifecycle.invalidateCurrentImage()

    assert.deepEqual(revoked, ['blob:current'])
    assert.equal(lifecycle.getState().status, 'idle')
  })

  for (const action of ['stopWaiting', 'dispose'] as const) {
    test(`does not publish a late decoded image after ${action}`, async () => {
      const decoded = deferred<ArrayBuffer>()
      const states: ImageGenerationState[] = []
      const successfulImages: unknown[] = []
      const header = Uint8Array.from(atob(squarePngBase64), (character) =>
        character.charCodeAt(0)
      )
      mock.method(
        Blob.prototype,
        'slice',
        () =>
          ({
            arrayBuffer: () => decoded.promise,
          }) as Blob
      )
      const createObjectURL = mock.method(
        URL,
        'createObjectURL',
        () => 'blob:late'
      )
      const lifecycle = createImageGenerationLifecycle(
        () => Promise.resolve({ data: [{ b64_json: squarePngBase64 }] }),
        (state) => states.push(state),
        (image) => successfulImages.push(image)
      )

      const generating = lifecycle.generate('late fixture', 'square')
      await Promise.resolve()
      lifecycle[action]()
      decoded.resolve(header.buffer)
      await generating

      assert.equal(createObjectURL.mock.calls.length, 0)
      assert.deepEqual(successfulImages, [])
      assert.equal(
        lifecycle.getState().status,
        action === 'dispose' ? 'idle' : 'error'
      )
      assert.equal(
        states.at(-1)?.status,
        action === 'dispose' ? 'idle' : 'error'
      )
    })
  }
})
