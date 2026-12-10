import assert from 'node:assert/strict'
import { after, afterEach, before, test } from 'node:test'

import { GlobalRegistrator } from '@happy-dom/global-registrator'

let api: typeof import('@/lib/api').api
let generateImage: typeof import('../api').generateImage
let originalAdapter: typeof api.defaults.adapter

before(async () => {
  GlobalRegistrator.register({ url: 'https://localhost/image-studio' })
  ;({ api } = await import('@/lib/api'))
  ;({ generateImage } = await import('../api'))
  originalAdapter = api.defaults.adapter
})
afterEach(() => {
  api.defaults.adapter = originalAdapter
})
after(() => GlobalRegistrator.unregister())

const requestId = '202612100206079392782958268d9d6gjhr0EC9'

test('preserves only safe response correlation fields after HTTP success', async () => {
  api.defaults.adapter = async (config) => ({
    config,
    status: 200,
    statusText: 'OK',
    headers: {
      'x-oneapi-request-id': requestId,
      authorization: 'private-secret',
    },
    data: { data: [{ b64_json: 'fixture' }], internal: 'private-detail' },
  })
  const result = await generateImage(
    'fixture',
    'portrait',
    new AbortController().signal,
    '0'
  )
  assert.deepEqual(result, {
    data: [{ b64_json: 'fixture' }],
    diagnosticContext: { requestId, httpStatus: 200 },
  })
})

test('classifies HTTP and network failures without retaining Axios secrets or arbitrary header values', async () => {
  for (const scenario of [
    {
      response: { status: 500, headers: { 'x-oneapi-request-id': requestId } },
      code: 'IMAGE_HTTP_ERROR',
      requestId,
      httpStatus: 500,
    },
    {
      response: {
        status: 500,
        headers: { 'x-oneapi-request-id': 'sk-private-secret' },
      },
      code: 'IMAGE_HTTP_ERROR',
      requestId: undefined,
      httpStatus: 500,
    },
    {
      response: undefined,
      code: 'IMAGE_NETWORK_ERROR',
      requestId: undefined,
      httpStatus: undefined,
    },
  ]) {
    let calls = 0
    api.defaults.adapter = async () => {
      calls += 1
      throw Object.assign(new Error('private response'), {
        response: scenario.response,
        config: {
          headers: { Authorization: 'private-secret' },
          data: 'private prompt',
        },
      })
    }
    await assert.rejects(
      generateImage('fixture', 'portrait', new AbortController().signal, '0'),
      (error: unknown) => {
        const safe = error as Error & { diagnostic?: unknown }
        assert.deepEqual(safe.diagnostic, {
          code: scenario.code,
          requestId: scenario.requestId,
          httpStatus: scenario.httpStatus,
        })
        assert.equal(JSON.stringify(safe).includes('private'), false)
        assert.equal('cause' in safe, false)
        return true
      }
    )
    assert.equal(calls, 1)
  }
})
