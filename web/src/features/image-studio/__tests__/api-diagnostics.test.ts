import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, test } from 'node:test'

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios'

import type { AuthBundle } from '@/stores/auth-store'

import type { ImageAspect } from '../types'

let api: typeof import('@/lib/api').api
let generateImage: typeof import('../api').generateImage
let originalAdapter: typeof api.defaults.adapter
let authStore: typeof import('@/stores/auth-store').useAuthStore
let refreshRequest: AxiosAdapter
const originalBroadcastChannel = globalThis.BroadcastChannel

function authBundle(expiresIn = 900): AuthBundle {
  const now = Math.floor(Date.now() / 1000)
  return {
    access_token: 'fixture-access',
    token_type: 'Bearer',
    access_expires_at: now + expiresIn,
    user: { id: 1, username: 'fixture', role: 1 },
    session: {
      sid: 'fixture-session',
      current: true,
      login_method: 'password',
      ip: '',
      user_agent: '',
      created_at: now,
      last_active_at: now,
      expires_at: now + 86400,
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

before(async () => {
  GlobalRegistrator.register({ url: 'https://localhost/image-studio' })
  // Exercise the browser storage fallback without leaving a Node channel open.
  Object.defineProperty(globalThis, 'BroadcastChannel', {
    configurable: true,
    value: undefined,
  })
  const { default: axios } = await import('axios')
  const originalDefault = axios.defaults.adapter
  axios.defaults.adapter = (config) => refreshRequest(config)
  ;({ api } = await import('@/lib/api'))
  ;({ generateImage } = await import('../api'))
  ;({ useAuthStore: authStore } = await import('@/stores/auth-store'))
  axios.defaults.adapter = originalDefault
  originalAdapter = api.defaults.adapter
})
beforeEach(() => {
  authStore.getState().auth.setBundle(authBundle())
  refreshRequest = async () => {
    throw new Error('Unexpected auth refresh')
  }
})
afterEach(() => {
  api.defaults.adapter = originalAdapter
  authStore.getState().auth.reset()
})

test('renews an expired or expiring session before each paid image request without replaying it', async () => {
  for (const reference of [
    undefined,
    new File(['fixture'], 'reference.png', { type: 'image/png' }),
  ]) {
    authStore.getState().auth.setBundle(authBundle(reference ? 30 : -1))
    const events: string[] = []
    const imageConfigs: InternalAxiosRequestConfig[] = []
    refreshRequest = async (config) => {
      events.push('refresh')
      assert.equal(config.url, '/api/user/auth/refresh')
      return {
        config,
        status: 200,
        statusText: 'OK',
        headers: {},
        data: {
          success: true,
          data: { ...authBundle(), access_token: 'fixture-renewed' },
        },
      }
    }
    api.defaults.adapter = async (config) => {
      events.push('image')
      imageConfigs.push(config)
      return {
        config,
        status: 200,
        statusText: 'OK',
        headers: {},
        data: { data: [] },
      }
    }
    await generateImage(
      'fixture',
      'portrait',
      new AbortController().signal,
      'revision-fixture',
      reference
    )
    assert.deepEqual(events, ['refresh', 'image'])
    assert.equal(imageConfigs.length, 1)
    const config = imageConfigs[0]
    assert.ok(config)
    assert.equal(config.headers.Authorization, 'Bearer fixture-renewed')
    assert.equal(config.skipAuthRefresh, true)
    assert.equal(
      config.url,
      reference ? '/pg/images/edits' : '/pg/images/generations'
    )
    assert.equal(
      config.headers['X-Image-Studio-Funding-Revision'],
      'revision-fixture'
    )
    if (reference) assert.equal(config.data instanceof FormData, true)
  }
})

test('does not send an image when refreshing the login session fails', async () => {
  for (const status of [401, 503]) {
    authStore.getState().auth.setBundle(authBundle(-1))
    refreshRequest = async (config) => ({
      config,
      status,
      statusText: 'Failed',
      headers: {},
      data: { success: false },
    })
    let imageRequests = 0
    api.defaults.adapter = async () => {
      imageRequests += 1
      throw new Error('Unexpected image request')
    }
    await assert.rejects(
      generateImage('fixture', 'portrait', new AbortController().signal, '0'),
      {
        message:
          status === 401
            ? 'Please sign in again to use the image studio.'
            : 'Network connection failed or server not responding',
      }
    )
    assert.equal(imageRequests, 0)
  }
})

test('image edit clients send ancestry only with an explicit reference, never as roles or account data', async () => {
  const { submitImageTask } = await import('../task-api')
  const context = [{ prompt: 'Keep the red logo', aspect: 'square' as const }]
  const reference = new File(['fixture'], 'reference.png', {
    type: 'image/png',
  })
  const references = [
    reference,
    new File(['second fixture'], 'second.png', { type: 'image/png' }),
  ]
  const calls: InternalAxiosRequestConfig[] = []
  api.defaults.adapter = async (config) => {
    calls.push(config)
    return {
      config,
      status: 200,
      statusText: 'OK',
      headers: {},
      data: { data: [] },
    }
  }
  const signal = new AbortController().signal
  await generateImage(
    'blue sky',
    'portrait',
    signal,
    '0',
    references,
    context,
    'gpt-image-2.5-flare'
  )
  await submitImageTask(
    'fixture-task',
    'fixture-browser',
    'blue sky',
    'portrait',
    '0',
    signal,
    references,
    context,
    'gpt-image-2.5-flare'
  )
  await submitImageTask(
    'upload-task',
    'fixture-browser',
    'fresh upload',
    'square',
    '0',
    signal,
    reference
  )
  assert.equal(calls.length, 3)
  assert.equal(calls[0]?.url, '/pg/images/edits')
  assert.equal(calls[1]?.url, '/pg/image-tasks/edits')
  for (const call of calls.slice(0, 2)) {
    assert.ok(call.data instanceof FormData)
    assert.equal(call.data.get('context'), JSON.stringify(context))
    assert.equal(call.data.get('model'), 'gpt-image-2.5-flare')
    assert.equal(call.data.get('prompt'), 'blue sky')
    assert.equal(call.data.get('aspect'), 'portrait')
    assert.deepEqual(
      await Promise.all(
        call.data.getAll('image').map((file) => {
          assert.ok(file instanceof File)
          return file.text()
        })
      ),
      ['fixture', 'second fixture']
    )
    assert.deepEqual([...call.data.keys()].sort(), [
      'aspect',
      'context',
      'image',
      'image',
      'model',
      'prompt',
    ])
  }
  assert.equal(calls[2]?.data.has('context'), false)
})

test('cancelling during authentication renewal prevents the image from being sent', async () => {
  authStore.getState().auth.setBundle(authBundle(-1))
  const started = deferred<void>()
  const release = deferred<void>()
  refreshRequest = async (config) => {
    started.resolve()
    await release.promise
    return {
      config,
      status: 200,
      statusText: 'OK',
      headers: {},
      data: { success: true, data: authBundle() },
    }
  }
  let imageRequests = 0
  api.defaults.adapter = async () => {
    imageRequests += 1
    throw new Error('Unexpected image request')
  }
  const controller = new AbortController()
  const pending = generateImage('fixture', 'portrait', controller.signal, '0')
  await started.promise
  controller.abort()
  release.resolve()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(imageRequests, 0)
})

test('empty reference arrays submit text-to-image JSON rather than an image edit', async () => {
  const { submitImageTask } = await import('../task-api')
  const calls: InternalAxiosRequestConfig[] = []
  api.defaults.adapter = async (config) => {
    calls.push(config)
    return { config, status: 200, statusText: 'OK', headers: {}, data: {} }
  }
  await submitImageTask(
    'empty-reference-task',
    'fixture-browser',
    'Revised text-only prompt',
    'portrait',
    '0',
    new AbortController().signal,
    [],
    [
      {
        prompt: 'Stale context must not accompany text-only generation',
        aspect: 'square',
      },
    ]
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, '/pg/image-tasks/generations')
  assert.equal(calls[0]?.headers['X-Image-Studio-Protocol'], '2')
  assert.deepEqual(JSON.parse(calls[0]?.data), {
    prompt: 'Revised text-only prompt',
    aspect: 'portrait',
  })
})

test('all seven supported aspects pass unchanged through generation and edit transports', async () => {
  const { submitImageTask } = await import('../task-api')
  const calls: InternalAxiosRequestConfig[] = []
  api.defaults.adapter = async (config) => {
    calls.push(config)
    return {
      config,
      status: 200,
      statusText: 'OK',
      headers: {},
      data: { data: [] },
    }
  }
  const signal = new AbortController().signal
  const reference = new File(['fixture'], 'reference.png', {
    type: 'image/png',
  })
  const aspects: ImageAspect[] = [
    'square',
    'landscape',
    'portrait',
    'landscape_4_3',
    'portrait_3_4',
    'landscape_16_9',
    'portrait_9_16',
  ]
  for (const aspect of aspects) {
    for (const image of [undefined, reference]) {
      await generateImage('Canvas request', aspect, signal, 'revision', image)
      await submitImageTask(
        `fixture-${aspect}`,
        'browser',
        'Canvas request',
        aspect,
        'revision',
        signal,
        image
      )
      for (const config of calls.slice(-2)) {
        assert.equal(
          config.headers['X-Image-Studio-Funding-Revision'],
          'revision'
        )
        if (image) {
          assert.ok(config.data instanceof FormData)
          assert.equal(config.data.get('aspect'), aspect)
          assert.equal(config.data.getAll('image').length, 1)
          assert.ok(config.url?.endsWith('/edits'))
        } else {
          assert.deepEqual(JSON.parse(config.data), {
            prompt: 'Canvas request',
            aspect,
          })
          assert.ok(config.url?.endsWith('/generations'))
        }
      }
    }
  }
  assert.equal(calls.length, 28)
  await assert.rejects(
    generateImage('Retired preset', 'xiaohongshu', signal, 'revision')
  )
  await assert.rejects(
    submitImageTask(
      'retired',
      'browser',
      'Retired preset',
      'xiaohongshu',
      'revision',
      signal
    )
  )
  assert.equal(calls.length, 28)
})

test('task protocol carries delivery proof only on receipt and never renews through GET', async () => {
  const {
    acknowledgeImageTask,
    cancelImageTask,
    receiveImageTask,
    renewImageTaskLease,
    submitImageTask,
  } = await import('../task-api')
  const calls: InternalAxiosRequestConfig[] = []
  api.defaults.adapter = async (config) => {
    calls.push(config)
    let data: unknown = {
      id: 'task',
      state: 'ready',
      has_result: true,
      expires_at: 1,
    }
    if (config.url?.endsWith('/result')) {
      data = {
        data: [{ b64_json: 'png' }],
        delivery_token: 'proof',
        private: 'never forward',
      }
    }
    if (config.url?.endsWith('/receipt')) {
      data = { id: 'task', state: 'received', has_result: false, expires_at: 1 }
    }
    if (config.method === 'delete') {
      data = {
        id: 'task',
        state: 'cancelled',
        has_result: false,
        expires_at: 1,
      }
    }
    return { config, status: 200, statusText: 'OK', headers: {}, data }
  }
  const signal = new AbortController().signal
  await submitImageTask('task', 'device', 'fixture', 'square', '0', signal)
  const result = await receiveImageTask('task', 'device', signal)
  assert.equal(result.delivery_token, 'proof')
  assert.equal('private' in result, false)
  assert.equal(
    calls.some((call) => call.url?.endsWith('/lease')),
    false
  )
  await renewImageTaskLease('task', 'device', signal)
  assert.equal(
    (await acknowledgeImageTask('task', 'device', 'proof', signal)).state,
    'received'
  )
  assert.equal(
    (await cancelImageTask('task', 'device', signal)).state,
    'cancelled'
  )
  for (const call of calls) {
    assert.equal(call.headers['X-Image-Studio-Protocol'], '2')
    assert.equal(call.headers['X-Image-Studio-Device'], 'device')
    if (call.url?.endsWith('/receipt')) {
      assert.deepEqual(JSON.parse(call.data), { delivery_token: 'proof' })
    } else {
      assert.equal((JSON.stringify(call.data) ?? '').includes('proof'), false)
    }
  }
})

test('legacy task receipt omits protocol-2 and proof and accepts its original 204 response', async () => {
  const {
    acknowledgeLegacyImageTask,
    legacyImageTaskStatus,
    receiveImageTask,
  } = await import('../task-api')
  const calls: InternalAxiosRequestConfig[] = []
  api.defaults.adapter = async (config) => {
    calls.push(config)
    const data = config.url?.endsWith('/result')
      ? { data: [{ b64_json: 'old-paid-png' }] }
      : {
          id: 'legacy',
          state: 'ready',
          has_result: true,
          expires_at: 1,
          protocol: 0,
        }
    return {
      config,
      status: config.url?.endsWith('/receipt') ? 204 : 200,
      statusText: 'OK',
      headers: {},
      data,
    }
  }
  const signal = new AbortController().signal
  assert.equal(
    (await legacyImageTaskStatus('legacy', 'device', signal)).protocol,
    0
  )
  assert.equal(
    (await receiveImageTask('legacy', 'device', signal, 0)).data?.[0]?.b64_json,
    'old-paid-png'
  )
  await acknowledgeLegacyImageTask('legacy', 'device', signal)
  for (const call of calls) {
    assert.equal(call.headers['X-Image-Studio-Protocol'], undefined)
    assert.notEqual(call.method, 'post')
    assert.notEqual(call.method, 'delete')
  }
  assert.deepEqual(JSON.parse(calls.at(-1)?.data), {})
})

test('does not charge a different account or login session returned during renewal', async () => {
  for (const changed of ['account', 'session']) {
    authStore.getState().auth.setBundle(authBundle(-1))
    const bundle = authBundle()
    if (changed === 'account') bundle.user = { ...bundle.user, id: 2 }
    else bundle.session = { ...bundle.session, sid: 'different-session' }
    refreshRequest = async (config) => ({
      config,
      status: 200,
      statusText: 'OK',
      headers: {},
      data: { success: true, data: bundle },
    })
    let imageRequests = 0
    api.defaults.adapter = async () => {
      imageRequests += 1
      throw new Error('Unexpected image request')
    }
    await assert.rejects(
      generateImage('fixture', 'portrait', new AbortController().signal, '0'),
      {
        message: 'Please sign in again to use the image studio.',
      }
    )
    assert.equal(imageRequests, 0)
  }
})

test('explains a server-side login rejection without refreshing and replaying the paid POST', async () => {
  let imageRequests = 0
  let refreshes = 0
  refreshRequest = async () => {
    refreshes += 1
    throw new Error('Unexpected auth refresh')
  }
  api.defaults.adapter = async (config) => {
    imageRequests += 1
    throw Object.assign(new Error('private server error'), {
      config,
      response: {
        status: 401,
        data: { code: 'AUTH_TOKEN_EXPIRED' },
        headers: { 'x-oneapi-request-id': requestId },
      },
    })
  }
  await assert.rejects(
    generateImage('fixture', 'portrait', new AbortController().signal, '0'),
    {
      message: 'Please sign in again to use the image studio.',
    }
  )
  assert.equal(imageRequests, 1)
  assert.equal(refreshes, 0)
})
after(() => {
  Object.defineProperty(globalThis, 'BroadcastChannel', {
    configurable: true,
    value: originalBroadcastChannel,
  })
  GlobalRegistrator.unregister()
})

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
