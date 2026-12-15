import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { deflateSync } from 'node:zlib'

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { Root } from 'react-dom/client'

import type { ImageGenerationRequest } from '../../hooks/use-image-generation'
import type { ImageContextTurn } from '../../lib/image-edit-context'
import type { ImageHistoryItem } from '../../lib/image-history'
import {
  type ImageReferences,
  referenceImageFiles,
} from '../../lib/image-references'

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
function pngBase64(width: number, height: number) {
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header[8] = 8
  header[9] = 6
  const raw = new Uint8Array((width * 4 + 1) * height)
  const chunk = (type: string, data: Uint8Array) => {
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
    return Buffer.from(bytes)
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array()),
  ]).toString('base64')
}
const landscapePngBase64 = pngBase64(1536, 1024)
const squarePngBase64 = pngBase64(1024, 1024)

let act: typeof import('react').act
let createElement: typeof import('react').createElement
let flushSync: typeof import('react-dom').flushSync
let createRoot: typeof import('react-dom/client').createRoot
let i18n: typeof import('@/i18n/config').default
let useAuthStore: typeof import('@/stores/auth-store').useAuthStore
let ImageHistoryPanel: typeof import('../image-studio-workbench').ImageHistoryPanel
let ImageHistoryUrlScope: typeof import('../image-studio-workbench').ImageHistoryUrlScope
let ImageStudioWorkbench: typeof import('../image-studio-workbench').ImageStudioWorkbench

let container: HTMLDivElement
let root: Root
let requests: Array<{
  model?: string
  aspect: string
  prompt: string
  signal: AbortSignal
  reference?: ImageReferences
}> = []
const nodeEnvironmentKey = ['NODE', 'ENV'].join('_')
const originalNodeEnvironment = process.env[nodeEnvironmentKey]
const originalCreateImageBitmap = globalThis.createImageBitmap

const pendingRequest: ImageGenerationRequest = (
  prompt,
  aspect,
  signal,
  reference,
  _context,
  model
) => {
  requests.push({ prompt, aspect, signal, reference, model })
  return new Promise(() => undefined)
}

function action(label: string, scope: ParentNode = document) {
  const element = scope.querySelector(`[aria-label="${label}"]`)
  assert.ok(element instanceof HTMLElement, label)
  return element
}
function chooseAspect(label: string, ratio?: string) {
  flushSync(() => {
    const size = container.querySelector('button[aria-haspopup="dialog"]')
    assert.ok(size instanceof HTMLButtonElement)
    size.click()
  })
  const option = [...document.querySelectorAll('[role="dialog"] button')].find(
    (button) =>
      button.textContent?.startsWith(label) &&
      (!ratio || button.textContent.endsWith(ratio))
  )
  assert.ok(option instanceof HTMLButtonElement)
  flushSync(() => option.click())
  const confirm = [...document.querySelectorAll('[role="dialog"] button')].find(
    (button) => button.textContent === 'Confirm'
  )
  assert.ok(confirm instanceof HTMLButtonElement)
  flushSync(() => confirm.click())
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve
  })
  return { promise, resolve }
}

function renderWorkbench(requestImage = pendingRequest) {
  flushSync(() =>
    root.render(createElement(ImageStudioWorkbench, { requestImage }))
  )
}

function createHistoryItem(id: string): ImageHistoryItem {
  return {
    aspect: 'square',
    blob: new Blob([new Uint8Array([1])], { type: 'image/png' }),
    createdAt: 1,
    generationId: `generation-${id}`,
    height: 1024,
    id,
    model: 'gpt-image-2',
    ownerId: 47,
    prompt: `Saved prompt ${id}`,
    size: '1024×1024 PNG',
    width: 1024,
  }
}

function HistoryUrlHarness(props: { history: ImageHistoryItem[] }) {
  return (
    <ImageHistoryUrlScope history={props.history}>
      {(urls: Record<string, string>) =>
        createElement(
          'div',
          null,
          props.history.map((item) =>
            createElement('img', {
              alt: item.id,
              key: item.id,
              src: urls[item.id],
            })
          )
        )
      }
    </ImageHistoryUrlScope>
  )
}

function generateButton() {
  return action('Generate image', container) as HTMLButtonElement
}

function setTextareaValue(value: string) {
  const textarea = container.querySelector('textarea') as HTMLTextAreaElement
  assert.ok(textarea)
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value'
  )?.set
  assert.ok(setter)
  setter.call(textarea, value)
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

function setQuantityValue(value: string) {
  const input = container.querySelector(
    'input[inputmode="numeric"]'
  ) as HTMLInputElement
  assert.ok(input)
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value'
  )?.set
  assert.ok(setter)
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

before(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/image-studio' })
  globalThis.createImageBitmap = async (source) => {
    assert.ok(source instanceof Blob)
    const header = new DataView(await source.slice(0, 33).arrayBuffer())
    return {
      width: header.getUint32(16),
      height: header.getUint32(20),
      close() {},
    } as ImageBitmap
  }
  process.env[nodeEnvironmentKey] = 'development'
  ;(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
  ;({ act, createElement } = await import('react'))
  ;({ flushSync } = await import('react-dom'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ default: i18n } = await import('@/i18n/config'))
  ;({ useAuthStore } = await import('@/stores/auth-store'))
  ;({ ImageHistoryPanel, ImageHistoryUrlScope, ImageStudioWorkbench } =
    await import('../image-studio-workbench'))
  await i18n.changeLanguage('en')
})

beforeEach(async () => {
  await i18n.changeLanguage('en')
  container = document.createElement('div')
  document.body.replaceChildren(container)
  root = createRoot(container)
  requests = []
  useAuthStore
    .getState()
    .auth.setUser({ id: 47, role: 1, username: 'image-history-test' })
  useAuthStore.getState().auth.setBootstrapState('complete')
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
    useAuthStore.getState().auth.reset('idle')
  })
  container.remove()
})

after(() => {
  globalThis.createImageBitmap = originalCreateImageBitmap
  GlobalRegistrator.unregister()
  if (originalNodeEnvironment === undefined) {
    delete process.env[nodeEnvironmentKey]
  } else {
    process.env[nodeEnvironmentKey] = originalNodeEnvironment
  }
})

describe('image studio workbench', () => {
  test('Edit preserves ancestry when references are appended; deleting the base starts a fresh task', async () => {
    const calls: Array<{
      prompt: string
      reference?: ImageReferences
      context?: ImageContextTurn[]
    }> = []
    await act(async () =>
      renderWorkbench(async (prompt, _aspect, _signal, reference, context) => {
        calls.push({ prompt, reference, context })
        return { data: [{ b64_json: squarePngBase64 }] }
      })
    )
    await act(async () => setTextareaValue('Keep the red logo'))
    await act(async () => generateButton().click())
    assert.equal(container.querySelector('img[alt="Reference image"]'), null)
    await act(async () => action('Edit image').click())
    assert.equal(calls.length, 1)
    assert.ok(container.querySelector('img[alt="Reference image"]'))
    await act(async () => setTextareaValue('Blue sky'))
    await act(async () => generateButton().click())
    assert.deepEqual(calls[1]?.context, [
      { prompt: 'Keep the red logo', aspect: 'square' },
    ])
    assert.ok(calls[1]?.reference)
    await act(async () => action('Edit image').click())
    await act(async () => setTextareaValue('Snow'))
    await act(async () => generateButton().click())
    assert.deepEqual(
      calls[2]?.context?.map((turn) => turn.prompt),
      ['Keep the red logo', 'Blue sky']
    )
    await act(async () => action('Edit image').click())
    const input = container.querySelector(
      'input[type="file"]'
    ) as HTMLInputElement
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [
        new File([Buffer.from(squarePngBase64, 'base64')], 'upload.png', {
          type: 'image/png',
        }),
      ],
    })
    await act(async () =>
      input.dispatchEvent(new Event('change', { bubbles: true }))
    )
    await act(async () => setTextareaValue('Use the additional reference'))
    await act(async () => generateButton().click())
    assert.ok(Array.isArray(calls[3]?.reference))
    assert.equal(calls[3].reference.length, 2)
    assert.deepEqual(
      calls[3]?.context?.map((turn) => turn.prompt),
      ['Keep the red logo', 'Blue sky', 'Snow']
    )
    await act(async () => action('Edit image').click())
    await act(async () =>
      input.dispatchEvent(new Event('change', { bubbles: true }))
    )
    await act(async () => action('Remove editing base image').click())
    assert.equal(
      container.querySelectorAll('img[alt="Reference image"]').length,
      1
    )
    await act(async () => setTextareaValue('A new independent task'))
    await act(async () => generateButton().click())
    assert.ok(calls[4]?.reference)
    assert.equal(calls[4]?.context, undefined)
  })

  test('viewing another batch version does not replace the reference explicitly selected for editing', async () => {
    const calls: Array<{
      reference?: ImageReferences
      context?: ImageContextTurn[]
    }> = []
    await act(async () =>
      renderWorkbench(async (_prompt, _aspect, _signal, reference, context) => {
        calls.push({ reference, context })
        return { data: [{ b64_json: squarePngBase64 }] }
      })
    )
    await act(async () => {
      setQuantityValue('2')
      setTextareaValue('Two alternatives')
    })
    await act(async () => generateButton().click())
    await act(async () => action('View image version 1').click())
    assert.equal(calls.length, 2)
    assert.equal(container.querySelector('img[alt="Reference image"]'), null)
    await act(async () => action('Edit image').click())
    const referenceUrl = container
      .querySelector('img[alt="Reference image"]')
      ?.getAttribute('src')
    await act(async () => action('View image version 2').click())
    assert.equal(
      container
        .querySelector('img[alt="Reference image"]')
        ?.getAttribute('src'),
      referenceUrl
    )
    await act(async () => {
      setQuantityValue('1')
      setTextareaValue('Only edit the chosen image')
    })
    await act(async () => generateButton().click())
    assert.deepEqual(calls[2]?.context, [
      { prompt: 'Two alternatives', aspect: 'square' },
    ])
    assert.ok(calls[2]?.reference)
  })

  test('changing account during edit reference decoding discards the old reference and context', async () => {
    await act(async () =>
      renderWorkbench(async () => ({ data: [{ b64_json: squarePngBase64 }] }))
    )
    await act(async () => setTextareaValue('Private image'))
    await act(async () => generateButton().click())
    const bitmap = deferred<ImageBitmap>()
    const original = globalThis.createImageBitmap
    globalThis.createImageBitmap = () => bitmap.promise
    try {
      await act(async () => action('Edit image').click())
      await act(async () =>
        useAuthStore
          .getState()
          .auth.setUser({ id: 48, role: 1, username: 'other' })
      )
      await act(async () =>
        bitmap.resolve({ width: 1024, height: 1024, close() {} } as ImageBitmap)
      )
      assert.equal(container.querySelector('img[alt="Reference image"]'), null)
      assert.equal(container.querySelector('img[alt="Generated image"]'), null)
    } finally {
      globalThis.createImageBitmap = original
    }
  })

  test('previews one reference locally and sends it only after generate, then removes it for text generation', async () => {
    await act(async () => renderWorkbench())
    const file = new File(
      [Buffer.from(squarePngBase64, 'base64')],
      'example.png',
      { type: 'image/png' }
    )
    const input = container.querySelector(
      'input[type="file"]'
    ) as HTMLInputElement
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [file],
    })
    await act(async () =>
      input.dispatchEvent(new Event('change', { bubbles: true }))
    )
    assert.ok(container.querySelector('img[alt="Reference image"]'))
    assert.equal(requests.length, 0)
    await act(async () => setTextareaValue('Change the color'))
    await act(async () => action('Generate image').click())
    assert.equal(requests.length, 1)
    assert.equal(referenceImageFiles(requests[0].reference)[0], file)
    assert.equal(action('Add image').getAttribute('aria-disabled'), 'true')
    assert.equal(container.querySelector('img[alt="Reference image"]'), null)
    await act(async () => action('Stop waiting').click())
    assert.equal(container.querySelector('img[alt="Reference image"]'), null)
    await act(async () => setTextareaValue('Text only'))
    await act(async () => action('Generate image').click())
    assert.equal(requests.length, 2)
    assert.equal(requests[1].reference, undefined)
  })

  test('rejects too many, oversized and corrupt reference files without a generation request', async () => {
    await act(async () => renderWorkbench())
    const png = new File(
      [Buffer.from(squarePngBase64, 'base64')],
      'valid.png',
      { type: 'image/png' }
    )
    for (const files of [
      Array.from({ length: 9 }, () => png),
      [new File(['bad'], 'bad.png', { type: 'image/png' })],
      [
        new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'large.png', {
          type: 'image/png',
        }),
      ],
    ]) {
      const input = container.querySelector(
        'input[type="file"]'
      ) as HTMLInputElement
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: files,
      })
      await act(async () =>
        input.dispatchEvent(new Event('change', { bubbles: true }))
      )
      assert.ok(container.querySelector('[role="alert"]'))
      assert.equal(container.querySelector('img[alt="Reference image"]'), null)
      assert.equal(
        action('Generate image').getAttribute('aria-disabled'),
        'true'
      )
      assert.equal(requests.length, 0)
    }
    await act(async () => action('Close').click())
    assert.equal(container.querySelector('[role="alert"]'), null)
  })

  test('appends reference images and removes only the selected thumbnail before submission', async () => {
    await act(async () => renderWorkbench())
    const files = ['first.png', 'second.png', 'third.png'].map(
      (name) =>
        new File([Buffer.from(squarePngBase64, 'base64')], name, {
          type: 'image/png',
        })
    )
    const input = container.querySelector(
      'input[type="file"]'
    ) as HTMLInputElement
    assert.equal(input.multiple, true)
    for (const selection of [files.slice(0, 2), files.slice(2)]) {
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: selection,
      })
      await act(async () =>
        input.dispatchEvent(new Event('change', { bubbles: true }))
      )
    }
    assert.equal(
      container.querySelectorAll('img[alt="Reference image"]').length,
      3
    )
    const removals = container.querySelectorAll<HTMLButtonElement>(
      '[aria-label^="Remove reference image "]'
    )
    await act(async () => removals[1].click())
    assert.equal(
      container.querySelectorAll('img[alt="Reference image"]').length,
      2
    )
    await act(async () =>
      setTextareaValue('Combine the two remaining references')
    )
    await act(async () => action('Generate image').click())
    assert.equal(requests.length, 1)
    assert.deepEqual(
      referenceImageFiles(requests[0].reference).map((file) => file.name),
      ['first.png', 'third.png']
    )
  })

  test('clears the reference when starting new or switching the signed-in account', async () => {
    await act(async () => renderWorkbench())
    const file = new File(
      [Buffer.from(squarePngBase64, 'base64')],
      'private.png',
      { type: 'image/png' }
    )
    for (const change of ['new', 'owner']) {
      const input = container.querySelector(
        'input[type="file"]'
      ) as HTMLInputElement
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [file],
      })
      await act(async () =>
        input.dispatchEvent(new Event('change', { bubbles: true }))
      )
      assert.ok(container.querySelector('img[alt="Reference image"]'))
      await act(async () => {
        if (change === 'new') action('New creation').click()
        else {
          useAuthStore
            .getState()
            .auth.setUser({ id: 48, role: 1, username: 'other' })
        }
      })
      assert.equal(container.querySelector('img[alt="Reference image"]'), null)
      assert.equal(requests.length, 0)
    }
  })
  test('discards a pending reference decode after a new creation or account switch', async () => {
    await act(async () => renderWorkbench())
    const decode = globalThis.createImageBitmap
    try {
      for (const change of ['new', 'owner']) {
        const pending = deferred<ImageBitmap>()
        globalThis.createImageBitmap = () => pending.promise
        const file = new File(['pending-image'], 'private.png', {
          type: 'image/png',
        })
        const input = container.querySelector(
          'input[type="file"]'
        ) as HTMLInputElement
        Object.defineProperty(input, 'files', {
          configurable: true,
          value: [file],
        })
        await act(async () => {
          input.dispatchEvent(new Event('change', { bubbles: true }))
        })
        assert.equal(
          action('Generate image').getAttribute('aria-disabled'),
          'true'
        )
        await act(async () => {
          if (change === 'new') action('New creation').click()
          else {
            useAuthStore
              .getState()
              .auth.setUser({ id: 48, role: 1, username: 'other' })
          }
        })
        let closed = false
        await act(async () => {
          pending.resolve({
            width: 512,
            height: 512,
            close() {
              closed = true
            },
          } as ImageBitmap)
        })
        assert.equal(closed, true)
        assert.equal(
          container.querySelector('img[alt="Reference image"]'),
          null
        )
        assert.equal(requests.length, 0)
      }
    } finally {
      globalThis.createImageBitmap = decode
    }
  })

  test('keeps composer labels visually hidden while preserving the prompt name and counter', async () => {
    for (const label of [
      'Current billing: My account',
      'Current billing: API Key',
    ]) {
      await act(async () =>
        root.render(
          createElement(ImageStudioWorkbench, {
            requestImage: pendingRequest,
            funding: {
              canGenerate: true,
              label,
              onOpen: () => undefined,
              dialog: () => null,
            },
          })
        )
      )
      const composer = container.querySelector('[data-image-studio-composer]')
      assert.ok(composer)
      assert.equal(composer.textContent?.includes(label), false)
      const textarea = composer.querySelector('textarea')
      assert.ok(textarea)
      const promptLabel = composer.querySelector(`label[for="${textarea.id}"]`)
      assert.equal(promptLabel?.textContent, i18n.t('Image prompt'))
      assert.equal(promptLabel?.classList.contains('sr-only'), true)
      assert.match(composer.textContent ?? '', /0 \/ 4000/)
      assert.equal(requests.length, 0)
    }
  })

  test('offers seven approved canvases and keeps automatic size unavailable', () => {
    renderWorkbench()
    for (const [label, ratio] of [
      ['Portrait', '2:3'],
      ['Landscape', '3:2'],
      ['Landscape', '4:3'],
      ['Portrait', '3:4'],
      ['Landscape', '16:9'],
      ['Portrait', '9:16'],
      ['Square image', '1:1'],
    ]) {
      chooseAspect(label, ratio)
      assert.ok(
        container.querySelector(`button[aria-label="Image size: ${ratio}"]`)
      )
    }
    flushSync(() => action('Image size: 1:1').click())
    const automatic = [
      ...document.querySelectorAll('[role="dialog"] button'),
    ].find((b) => b.textContent?.startsWith('Automatic'))
    assert.ok(automatic instanceof HTMLElement)
    flushSync(() => automatic.click())
    assert.match(
      document.querySelector('[data-size-result]')?.textContent ?? '',
      /not available yet/
    )
    const confirm = [
      ...document.querySelectorAll('[role="dialog"] button'),
    ].find((b) => b.textContent === 'Confirm') as HTMLButtonElement
    assert.equal(confirm.disabled, true)
    assert.equal(requests.length, 0)
  })

  test('does not loop when the real history URL scope updates after history initialization', async () => {
    const originalConsoleError = console.error
    const consoleErrors: string[] = []
    console.error = (...arguments_) => {
      consoleErrors.push(arguments_.join(' '))
    }
    try {
      await act(async () => {
        useAuthStore.getState().auth.setBootstrapState('checking')
        renderWorkbench()
      })
      assert.equal(
        consoleErrors.some((message) =>
          message.includes('Maximum update depth exceeded')
        ),
        false
      )
    } finally {
      console.error = originalConsoleError
    }
  })

  test('keeps generation available when local image history cannot open', async () => {
    const originalIndexedDb = globalThis.indexedDB
    globalThis.indexedDB = undefined as unknown as IDBFactory
    try {
      renderWorkbench()
      await act(async () => {
        await Promise.resolve()
      })
      assert.match(container.textContent ?? '', /not saved to history/)
      flushSync(() => setTextareaValue('A local failure fixture'))
      flushSync(() => generateButton().click())
      assert.equal(requests.length, 1)
    } finally {
      globalThis.indexedDB = originalIndexedDb
    }
  })

  test('sends one request and stop aborts waiting without an automatic retry', async () => {
    renderWorkbench()
    flushSync(() => setTextareaValue('画一只猫'))
    flushSync(() => generateButton().click())
    assert.deepEqual(
      requests.map(({ prompt, aspect }) => ({ prompt, aspect })),
      [{ prompt: '画一只猫', aspect: 'square' }]
    )
    assert.equal(container.querySelector('[aria-label="Generate image"]'), null)
    flushSync(() => action('Stop waiting').click())
    assert.equal(requests[0].signal.aborted, true)
    assert.equal(requests.length, 1)
  })

  test('leaving and reopening the workbench aborts waiting without resending or displaying a late result', async () => {
    const response = deferred<{ data: Array<{ b64_json: string }> }>()
    const requestImage: ImageGenerationRequest = (prompt, aspect, signal) => {
      requests.push({ prompt, aspect, signal })
      return response.promise
    }
    renderWorkbench(requestImage)
    flushSync(() => setTextareaValue('Interrupted page fixture'))
    flushSync(() => generateButton().click())
    assert.equal(requests.length, 1)

    flushSync(() => root.render(null))
    assert.equal(requests[0].signal.aborted, true)
    renderWorkbench(requestImage)
    await act(async () => {
      response.resolve({ data: [{ b64_json: squarePngBase64 }] })
    })

    assert.equal(requests.length, 1)
    assert.equal(container.querySelector('textarea')?.value, '')
    assert.equal(container.querySelector('img[alt="Generated image"]'), null)
    assert.equal(container.querySelector('[aria-label="Stop waiting"]'), null)
    assert.ok(generateButton())
  })

  test('snapshots the selected aspect for a pending request and its successful result', async () => {
    const response = deferred<{ data: Array<{ b64_json: string }> }>()
    renderWorkbench((prompt, aspect, signal) => {
      requests.push({ prompt, aspect, signal })
      return response.promise
    })
    chooseAspect('Landscape')
    flushSync(() => setTextareaValue('A wide local fixture'))
    flushSync(() => generateButton().click())
    assert.equal(
      (action('Image size: 3:2') as HTMLButtonElement).disabled,
      true
    )
    assert.equal(requests[0].aspect, 'landscape')
    response.resolve({ data: [{ b64_json: landscapePngBase64 }] })
    await act(async () => {
      await Promise.resolve()
    })
    const image = container.querySelector('img[alt="Generated image"]')
    assert.equal(image?.getAttribute('width'), '1536')
    assert.equal(image?.getAttribute('height'), '1024')
    assert.match(image?.className ?? '', /object-contain/)
    assert.ok(container.querySelector('[aria-label="Image size: 3:2"]'))
  })

  test('clears the submitted prompt and references immediately while generation is pending', async () => {
    const response = deferred<{ data: Array<{ b64_json: string }> }>()
    renderWorkbench(() => response.promise)
    const input = container.querySelector(
      'input[type="file"]'
    ) as HTMLInputElement
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [
        new File([Buffer.from(squarePngBase64, 'base64')], 'source.png', {
          type: 'image/png',
        }),
      ],
    })
    await act(async () =>
      input.dispatchEvent(new Event('change', { bubbles: true }))
    )
    await act(async () => setTextareaValue('Submitted prompt'))
    await act(async () => generateButton().click())
    assert.equal(container.querySelector('img[alt="Reference image"]'), null)
    assert.equal(container.querySelector('textarea')?.value, '')
    await act(async () =>
      response.resolve({ data: [{ b64_json: squarePngBase64 }] })
    )
    assert.equal(
      (container.querySelector('textarea') as HTMLTextAreaElement).value,
      ''
    )
    assert.equal(container.querySelector('img[alt="Reference image"]'), null)
    assert.ok(container.querySelector('img[alt="Generated image"]'))
    assert.ok(action('Image size: 1:1'))
  })

  test('disables the cleared prompt during generation and enables it after completion', async () => {
    const response = deferred<{ data: Array<{ b64_json: string }> }>()
    renderWorkbench(() => response.promise)
    await act(async () => setTextareaValue('First prompt'))
    await act(async () => generateButton().click())
    assert.equal(container.querySelector('textarea')?.disabled, true)
    assert.equal(container.querySelector('textarea')?.value, '')
    await act(async () =>
      response.resolve({ data: [{ b64_json: squarePngBase64 }] })
    )
    assert.equal(
      (container.querySelector('textarea') as HTMLTextAreaElement).value,
      ''
    )
    assert.equal(container.querySelector('textarea')?.disabled, false)
    await act(async () => setTextareaValue('Next prompt'))
    assert.equal(
      (container.querySelector('textarea') as HTMLTextAreaElement).value,
      'Next prompt'
    )
  })

  test('enforces the 4,000 Unicode code point boundary', () => {
    renderWorkbench()
    flushSync(() =>
      setTextareaValue(String.fromCodePoint(0x1f600).repeat(4000))
    )
    assert.equal(generateButton().getAttribute('aria-disabled'), null)
    assert.match(container.textContent ?? '', /4000 \/ 4000/)
    flushSync(() =>
      setTextareaValue(String.fromCodePoint(0x1f600).repeat(4001))
    )
    assert.equal(generateButton().getAttribute('aria-disabled'), 'true')
    flushSync(() => generateButton().click())
    assert.equal(requests.length, 0)
  })

  test('validates quantity before sending and renders every completed image with the chosen count retained', async () => {
    await act(async () =>
      renderWorkbench(async (prompt, aspect, signal, reference) => {
        requests.push({ prompt, aspect, signal, reference })
        return { data: [{ b64_json: squarePngBase64 }] }
      })
    )
    await act(async () => setTextareaValue('One batch'))
    const quantity = container.querySelector(
      'input[inputmode="numeric"]'
    ) as HTMLInputElement
    assert.equal(quantity.value, '1')
    assert.equal(quantity.type, 'text')
    assert.equal(container.querySelector('input[type="number"]'), null)
    for (const invalid of ['', '0', '1.5', '11', '1e1', '-1', 'abc']) {
      await act(async () => setQuantityValue(invalid))
      assert.equal(quantity.getAttribute('aria-invalid'), 'true')
      await act(async () => generateButton().click())
      assert.equal(requests.length, 0)
    }
    await act(async () => setQuantityValue('2'))
    await act(async () => generateButton().click())
    assert.equal(requests.length, 2)
    assert.deepEqual(
      requests.map((request) => request.prompt),
      ['One batch', 'One batch']
    )
    assert.equal(quantity.value, '2')
    assert.equal(
      (container.querySelector('textarea') as HTMLTextAreaElement).value,
      ''
    )
    assert.ok(action('View image version 1'))
    assert.ok(action('View image version 2'))
    await act(async () => action('View image version 1').click())
    assert.equal(
      action('View image version 1').getAttribute('aria-pressed'),
      'true'
    )
    assert.ok(action('Download image'))
  })

  test('keeps completed images after a later legacy batch request fails without retrying', async () => {
    await act(async () =>
      renderWorkbench(async (prompt, aspect, signal) => {
        requests.push({ prompt, aspect, signal })
        if (requests.length === 2) throw new Error('second request failed')
        return { data: [{ b64_json: squarePngBase64 }] }
      })
    )
    await act(async () => {
      setTextareaValue('Partial batch')
      setQuantityValue('3')
    })
    await act(async () => generateButton().click())
    assert.equal(requests.length, 2)
    assert.ok(container.querySelector('img[alt="Generated image"]'))
    assert.match(
      container.querySelector('[role="alert"]')?.textContent ?? '',
      /1 of 3/
    )
    assert.equal(
      (container.querySelector('textarea') as HTMLTextAreaElement).value,
      ''
    )
  })

  test('provides icon-only accessible download and reuse actions without generating twice', async () => {
    renderWorkbench(async () => {
      requests.push({
        prompt: '',
        aspect: 'square',
        signal: new AbortController().signal,
      })
      return { data: [{ b64_json: squarePngBase64 }] }
    })
    flushSync(() => setTextareaValue('A fixed local test image'))
    flushSync(() => generateButton().click())
    await act(async () => {
      await Promise.resolve()
    })
    const stage = container.querySelector('[data-image-studio-stage]')
    assert.ok(stage)
    assert.ok(stage.querySelector('img[alt="Generated image"]'))
    const download = action('Download image', stage)
    assert.equal(download.tagName, 'A')
    assert.equal(download.textContent, '')
    assert.equal(download.getAttribute('download'), 'image-studio.png')
    flushSync(() => setTextareaValue('Replacement'))
    flushSync(() => action('Reuse prompt and settings', stage).click())
    assert.equal(
      (container.querySelector('textarea') as HTMLTextAreaElement).value,
      'A fixed local test image'
    )
    assert.equal(requests.length, 1)
  })

  test('shows a safe diagnostic and request ID when a received image cannot be decoded', async () => {
    const requestId = '202612100206079392782958268d9d6gjhr0EC9'
    const original = globalThis.createImageBitmap
    globalThis.createImageBitmap = async () => {
      throw new DOMException('private decoder detail', 'EncodingError')
    }
    try {
      renderWorkbench(async () => ({
        data: [{ b64_json: squarePngBase64 }],
        diagnosticContext: { requestId, httpStatus: 200 },
      }))
      flushSync(() => setTextareaValue('A local fixture'))
      await act(async () => generateButton().click())
      const alert = container.querySelector('[role="alert"]')
      assert.ok(alert?.textContent?.includes('IMAGE_DECODE_FAILED'))
      assert.ok(alert?.textContent?.includes(requestId))
      assert.ok(alert?.textContent?.includes('HTTP 200'))
      assert.equal(
        alert?.textContent?.includes('private decoder detail'),
        false
      )
    } finally {
      globalThis.createImageBitmap = original
    }
  })

  test('removes the current image from the DOM after the authenticated owner changes', async () => {
    const revoked: string[] = []
    const originalCreateObjectUrl = URL.createObjectURL
    const originalRevokeObjectUrl = URL.revokeObjectURL
    URL.createObjectURL = () => 'blob:current-owner'
    URL.revokeObjectURL = (url) => revoked.push(url)
    try {
      renderWorkbench(async () => ({
        data: [{ b64_json: squarePngBase64 }],
      }))
      flushSync(() => setTextareaValue('A private local fixture'))
      flushSync(() => generateButton().click())
      await act(async () => {
        await Promise.resolve()
      })
      assert.ok(container.querySelector('img[alt="Generated image"]'))

      flushSync(() => {
        useAuthStore.getState().auth.setUser({
          id: 48,
          role: 1,
          username: 'next-owner',
        })
      })
      await act(async () => {
        await Promise.resolve()
      })
      assert.equal(container.querySelector('img[alt="Generated image"]'), null)
      assert.deepEqual(revoked, ['blob:current-owner'])
    } finally {
      URL.createObjectURL = originalCreateObjectUrl
      URL.revokeObjectURL = originalRevokeObjectUrl
    }
  })

  test('fails closed when a deferred success resolves after changing owners or logging out', async () => {
    const revoked: string[] = []
    const originalCreateObjectUrl = URL.createObjectURL
    const originalRevokeObjectUrl = URL.revokeObjectURL
    let createdUrls = 0
    URL.createObjectURL = () => `blob:late-${++createdUrls}`
    URL.revokeObjectURL = (url) => revoked.push(url)
    try {
      for (const nextAuth of [
        { id: 48, bootstrapState: 'complete' as const },
        { id: null, bootstrapState: 'complete' as const },
      ]) {
        requests = []
        const response = deferred<{
          data: Array<{ b64_json: string }>
        }>()
        renderWorkbench((prompt, aspect, signal) => {
          requests.push({ prompt, aspect, signal })
          return response.promise
        })
        flushSync(() => setTextareaValue('A deferred local fixture'))
        flushSync(() => generateButton().click())
        assert.equal(requests.length, 1)
        assert.equal(requests[0]?.prompt, 'A deferred local fixture')
        assert.equal(requests[0]?.signal.aborted, false)

        flushSync(() => {
          useAuthStore
            .getState()
            .auth.setUser(
              nextAuth.id === null
                ? null
                : { id: nextAuth.id, role: 1, username: 'next-owner' }
            )
          useAuthStore
            .getState()
            .auth.setBootstrapState(nextAuth.bootstrapState)
        })
        response.resolve({ data: [{ b64_json: squarePngBase64 }] })
        await act(async () => {
          await Promise.resolve()
        })

        assert.equal(requests.length, 1)
        assert.equal(
          container.querySelector('img[alt="Generated image"]'),
          null
        )
        assert.equal(
          container.querySelectorAll('[data-image-history-list] img').length,
          0
        )
        useAuthStore
          .getState()
          .auth.setUser({ id: 47, role: 1, username: 'image-history-test' })
      }
      assert.equal(createdUrls, 0)
      assert.deepEqual(revoked, [])
    } finally {
      URL.createObjectURL = originalCreateObjectUrl
      URL.revokeObjectURL = originalRevokeObjectUrl
    }
  })

  test('shows history metadata beneath each image with separate download and delete actions', () => {
    const selected: string[] = [],
      removed: string[] = []
    const item = createHistoryItem('one')
    flushSync(() =>
      root.render(
        createElement(ImageHistoryPanel, {
          history: [item],
          historyUrls: { one: 'blob:saved' },
          onRemove: (id) => removed.push(id),
          onSelect: (id) => selected.push(id),
          selectedHistoryId: null,
        })
      )
    )
    action('View saved image: 1024 × 1024').click()
    assert.deepEqual(selected, ['one'])
    action('Delete image').click()
    assert.deepEqual(removed, ['one'])
    assert.equal(action('Download image').getAttribute('href'), 'blob:saved')
    assert.doesNotMatch(
      container.querySelector('article')?.textContent ?? '',
      /Saved prompt one/
    )
    assert.match(
      container.querySelector('article')?.textContent ?? '',
      /1024 × 1024 · PNG/
    )
    assert.ok(container.querySelector('time[datetime]'))
    assert.match(
      container.textContent ?? '',
      /Image history is stored in this browser/
    )
    assert.equal(
      container.querySelector('article [data-slot="tooltip-content"]'),
      null
    )
  })

  test('reclaims history URLs when the selected list is replaced and unmounted', () => {
    const revoked: string[] = []
    const originalCreateObjectUrl = URL.createObjectURL
    const originalRevokeObjectUrl = URL.revokeObjectURL
    let counter = 0
    URL.createObjectURL = () => `blob:history-${++counter}`
    URL.revokeObjectURL = (url) => revoked.push(url)
    try {
      flushSync(() =>
        root.render(
          createElement(HistoryUrlHarness, {
            history: [createHistoryItem('one')],
          })
        )
      )
      flushSync(() =>
        root.render(
          createElement(HistoryUrlHarness, {
            history: [createHistoryItem('two')],
          })
        )
      )
      flushSync(() => root.unmount())
      assert.deepEqual(revoked, ['blob:history-1', 'blob:history-2'])
      root = createRoot(container)
    } finally {
      URL.createObjectURL = originalCreateObjectUrl
      URL.revokeObjectURL = originalRevokeObjectUrl
    }
  })

  test('renders saved image dates in both Chinese interface locales', async () => {
    for (const language of ['zhCN', 'zhTW']) {
      await i18n.changeLanguage(language)
      flushSync(() =>
        root.render(
          createElement(ImageHistoryPanel, {
            history: [createHistoryItem('localized')],
            historyUrls: { localized: 'blob:saved' },
            onRemove: () => undefined,
            onSelect: () => undefined,
            selectedHistoryId: null,
          })
        )
      )
      assert.ok(container.querySelector('time')?.textContent)
      assert.match(container.textContent ?? '', /1024 × 1024/)
    }
  })

  test('submits the chosen variant and locks the selection while generating', async () => {
    renderWorkbench()
    const select = action('Model') as HTMLSelectElement
    await act(async () => {
      select.value = 'gpt-image-2.5-flare'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => setTextareaValue('sunset'))
    await act(async () => generateButton().click())
    assert.equal(requests[0]?.model, 'gpt-image-2.5-flare')
    assert.equal(select.disabled, true)
  })

  test('keeps one model dropdown and disables key settings when not connected', () => {
    renderWorkbench()
    const select = container.querySelector(
      'select[aria-label="Model"]'
    ) as HTMLSelectElement
    assert.deepEqual(
      Array.from(select.options, (option) => option.value),
      [
        'gpt-image-2.6-sunburst',
        'gpt-image-2.6-flare',
        'gpt-image-2.5-sunburst',
        'gpt-image-2.5-flare',
        'gpt-image-2',
      ]
    )
    assert.equal(select.value, 'gpt-image-2.6-sunburst')
    for (const label of ['API Key settings']) {
      assert.equal(action(label).getAttribute('aria-disabled'), 'true')
      action(label).click()
    }
    assert.notEqual(action('Add image').getAttribute('aria-disabled'), 'true')
    assert.ok(container.querySelector('input[type="file"]'))
    assert.equal(requests.length, 0)
  })

  test('localizes the workspace and accessible icon actions', async () => {
    await i18n.changeLanguage('zhCN')
    renderWorkbench()
    assert.equal(container.querySelector('h1')?.textContent, '生图工作室')
    assert.ok(action('新建'))
    assert.ok(action('添加图片'))
    assert.ok(container.querySelector('label')?.textContent?.includes('提示词'))
    await i18n.changeLanguage('en')
  })

  test('starts a new creation without clearing saved history or sending a request', async () => {
    renderWorkbench(async () => ({ data: [{ b64_json: squarePngBase64 }] }))
    flushSync(() => setTextareaValue('A previous prompt'))
    flushSync(() => generateButton().click())
    await act(async () => {
      await Promise.resolve()
    })
    assert.ok(container.querySelector('img[alt="Generated image"]'))
    flushSync(() => action('New creation').click())
    assert.equal(container.querySelector('img[alt="Generated image"]'), null)
    assert.equal(
      (container.querySelector('textarea') as HTMLTextAreaElement).value,
      ''
    )
  })

  test('keeps the composer after the scrollable stage inside its named container', () => {
    renderWorkbench()
    const page = container.querySelector('[data-image-studio-page]')
    const stage = container.querySelector('[data-image-studio-stage]')
    const composer = container.querySelector('[data-image-studio-composer]')
    assert.ok(page && stage && composer)
    assert.match(page.className, /@container\/image-studio/)
    assert.match(stage.className, /overflow-y-auto/)
    assert.equal(stage.nextElementSibling, composer)
    assert.equal(container.querySelectorAll('textarea').length, 1)
    assert.ok(
      composer.querySelector(
        '[data-image-studio-config] [aria-label="Generate image"]'
      )
    )
  })

  test('opens complete history and returns to preview without a model request', () => {
    renderWorkbench()
    const all = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'View all history'
    )
    assert.ok(all)
    flushSync(() => all.click())
    assert.match(
      container.querySelector('[data-image-studio-stage]')?.textContent ?? '',
      /stored in this browser/
    )
    assert.equal(container.querySelector('[data-image-studio-composer]'), null)
    flushSync(() => action('Back to preview').click())
    assert.ok(container.querySelector('[data-image-studio-composer]'))
    assert.equal(
      container.querySelector('[aria-label="Back to preview"]'),
      null
    )
    assert.equal(requests.length, 0)
  })
})
