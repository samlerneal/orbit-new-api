import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, test } from 'node:test'

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { Root } from 'react-dom/client'

import type { StudioKeyClient } from '../../key-api'
import type { StudioFunding, StudioKeyDetails } from '../../lib/studio-funding'

let act: typeof import('react').act
let createElement: typeof import('react').createElement
let createRoot: typeof import('react-dom/client').createRoot
let StudioKeyDialog: typeof import('../studio-key-dialog').StudioKeyDialog
let useStudioFunding: typeof import('../../hooks/use-studio-funding').useStudioFunding
let useAuthStore: typeof import('@/stores/auth-store').useAuthStore
let container: HTMLDivElement
let root: Root
const details: StudioKeyDetails = {
  tail: '1234',
  status: 'valid',
  remaining_quota: 500000,
  unlimited: false,
  expires_at: -1,
}
const initial: StudioFunding = { mode: 'account', revision: '0', key: null }
let saved: StudioFunding | null = null
let closed = 0
let client: StudioKeyClient
let calls: Array<{ action: string; value?: string }> = []

function button(text: string) {
  const found = [...document.querySelectorAll('button')].find(
    (item) => item.textContent === text
  )
  assert.ok(found instanceof HTMLButtonElement, text)
  return found
}

async function click(text: string) {
  await act(async () => button(text).click())
}

before(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/image-studio' })
  process.env[['NODE', 'ENV'].join('_')] = 'development'
  ;(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
  ;({ act, createElement } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ StudioKeyDialog } = await import('../studio-key-dialog'))
  ;({ useStudioFunding } = await import('../../hooks/use-studio-funding'))
  ;({ useAuthStore } = await import('@/stores/auth-store'))
  const { default: i18n } = await import('@/i18n/config')
  await i18n.changeLanguage('en')
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.replaceChildren(container)
  root = createRoot(container)
  saved = null
  closed = 0
  calls = []
  client = {
    async load() {
      return initial
    },
    async validate(key) {
      calls.push({ action: 'validate', value: key })
      return details
    },
    async save(mode, revision, key) {
      calls.push({ action: 'save', value: key ?? revision })
      return { mode, revision: 'new', key: details }
    },
    async remove(revision) {
      calls.push({ action: 'remove', value: revision })
      return { ...initial, revision: 'removed' }
    },
  }
  useAuthStore.getState().auth.setUser({ id: 102, username: 'actor', role: 1 })
  useAuthStore.getState().auth.setBootstrapState('complete')
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  useAuthStore.getState().auth.reset('idle')
})
after(async () => GlobalRegistrator.unregister())

async function render(funding = initial, locked = false) {
  await act(async () =>
    root.render(
      createElement(StudioKeyDialog, {
        client,
        funding,
        locked,
        onClose: () => {
          closed++
        },
        onSaved: (value: StudioFunding) => {
          saved = value
        },
      })
    )
  )
}

test('billing selection moves the primary highlight without saving configuration', async () => {
  await render()
  const account = button('My account')
  const key = button('API Key')
  for (const option of [account, key]) {
    assert.equal(option.classList.contains('aria-pressed:bg-primary/20'), true)
    assert.equal(option.classList.contains('aria-pressed:ring-primary'), true)
  }
  assert.equal(account.getAttribute('aria-pressed'), 'true')
  assert.equal(key.getAttribute('aria-pressed'), 'false')
  await click('API Key')
  assert.equal(account.getAttribute('aria-pressed'), 'false')
  assert.equal(key.getAttribute('aria-pressed'), 'true')
  await click('My account')
  assert.equal(account.getAttribute('aria-pressed'), 'true')
  assert.equal(key.getAttribute('aria-pressed'), 'false')
  assert.deepEqual(calls, [])
  assert.equal(saved, null)
})

test('validate does not save; saving is explicit and keys are not persisted in browser storage', async () => {
  await render()
  await click('API Key')
  assert.equal(button('Save').disabled, true)
  const input = document.querySelector('input')
  assert.ok(input instanceof HTMLInputElement)
  assert.equal(input.type, 'password')
  const secret = 'sk-testMemoryOnly12345678901234567890'
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )?.set
    assert.ok(setter)
    setter.call(input, secret)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('Verify Key')
  assert.deepEqual(calls, [{ action: 'validate', value: secret }])
  assert.equal(saved, null)
  assert.equal(button('Save').disabled, false)
  assert.ok(!document.body.textContent?.includes('gpt-image'))
  await click('Save')
  assert.equal(calls[1]?.action, 'save')
  assert.equal((saved as StudioFunding | null)?.mode, 'key')
  assert.equal(input.value, '')
  assert.equal(closed, 1)
  for (const storage of [localStorage, sessionStorage]) {
    for (let index = 0; index < storage.length; index++) {
      const name = storage.key(index)
      assert.ok(name)
      assert.ok(!storage.getItem(name)?.includes(secret))
    }
  }
})

test('saved key has only Remove; confirmation switches to account without disabling original key', async () => {
  await render({ mode: 'key', revision: 'saved', key: details })
  assert.equal(document.querySelector('input'), null)
  assert.ok(!document.body.textContent?.includes('Replace'))
  await click('Remove')
  assert.equal(calls.length, 0)
  await click('Cancel')
  assert.equal(calls.length, 0)
  await click('Remove')
  await click('Remove and use my account')
  assert.deepEqual(calls, [{ action: 'remove', value: 'saved' }])
  assert.equal(saved?.mode, 'account')
})

test('invalid key never silently switches to account; generation locks configuration writes', async () => {
  await render({
    mode: 'key',
    revision: 'saved',
    key: { ...details, status: 'IMAGE_STUDIO_KEY_INVALID' },
  })
  assert.equal(button('Save').disabled, true)
  assert.ok(
    document.body.textContent?.includes('Your own balance will not be charged')
  )
  assert.equal(calls.length, 0)
  await act(async () => root.unmount())
  root = createRoot(container)
  await render({ mode: 'key', revision: 'saved', key: details }, true)
  assert.equal(button('Save').disabled, true)
  assert.equal(button('Remove').disabled, true)
})

let captured: ReturnType<typeof useStudioFunding>
function FundingHarness() {
  captured = useStudioFunding(client)
  return null
}

test('late settings from a previous login cannot enable billing for the next user', async () => {
  const pending: Array<(value: StudioFunding) => void> = []
  client.load = () => new Promise((resolve) => pending.push(resolve))
  await act(async () => root.render(createElement(FundingHarness)))
  assert.equal(captured.funding, null)
  await act(async () =>
    useAuthStore
      .getState()
      .auth.setUser({ id: 103, username: 'other', role: 1 })
  )
  const previous = pending[0]
  assert.ok(previous)
  await act(async () =>
    previous({ mode: 'key', revision: 'old', key: details })
  )
  assert.equal(captured.funding, null)
  const current = pending[1]
  assert.ok(current)
  await act(async () => current(initial))
  assert.equal((captured.funding as StudioFunding | null)?.mode, 'account')
  assert.equal(captured.owner, 103)
})

test('settings load failure is fail-closed, not default account billing', async () => {
  client.load = async () => {
    throw new Error('unavailable')
  }
  await act(async () => root.render(createElement(FundingHarness)))
  assert.equal(captured.funding, null)
  assert.ok(captured.error)
  assert.equal(captured.loading, false)
})

test('API client keeps dashboard authentication and never places the entered Key in headers or a URL', async () => {
  const { api } = await import('@/lib/api')
  const { studioKeyClient } = await import('../../key-api')
  const { generateImage } = await import('../../api')
  const adapter = api.defaults.adapter
  const observed: Array<{
    url?: string
    authorization: unknown
    body: string
    refresh?: boolean
    revision: unknown
  }> = []
  useAuthStore.setState((state) => ({
    auth: {
      ...state.auth,
      accessToken: 'dashboard-actor-token',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 900,
      session: {
        sid: 'fixture-session',
        current: true,
        login_method: 'password',
        ip: '',
        user_agent: '',
        created_at: 1,
        last_active_at: 1,
        expires_at: Math.floor(Date.now() / 1000) + 86400,
      },
    },
  }))
  api.defaults.adapter = async (config) => {
    observed.push({
      url: config.url,
      authorization: config.headers.Authorization,
      body: String(config.data),
      refresh: config.skipAuthRefresh,
      revision: config.headers['X-Image-Studio-Funding-Revision'],
    })
    return {
      data: { success: true, data: details },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    }
  }
  try {
    const key = 'sk-localTestKey123456789012345678901234567890'
    await studioKeyClient.validate(key)
    await studioKeyClient.save('key', 'revision-one', key)
    await generateImage(
      'scene',
      'square',
      new AbortController().signal,
      'revision-two'
    )
    assert.equal(observed.length, 3)
    for (const request of observed) {
      assert.equal(request.authorization, 'Bearer dashboard-actor-token')
      assert.ok(!request.url?.includes(key))
      assert.equal(request.refresh, true)
    }
    assert.deepEqual(JSON.parse(observed[0]?.body ?? '{}'), { key })
    assert.deepEqual(JSON.parse(observed[2]?.body ?? '{}'), {
      prompt: 'scene',
      aspect: 'square',
    })
    assert.equal(observed[2]?.revision, 'revision-two')
  } finally {
    api.defaults.adapter = adapter
  }
})
