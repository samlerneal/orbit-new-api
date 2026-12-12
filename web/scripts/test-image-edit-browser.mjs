import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const webDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
)
const requireFromWeb = createRequire(path.join(webDirectory, 'package.json'))
const { chromium } = requireFromWeb(
  process.env.PLAYWRIGHT_MODULE_PATH || 'playwright'
)
const { createRsbuild } = requireFromWeb('@rsbuild/core')
const { pluginTailwindcss } = requireFromWeb('@rsbuild/plugin-tailwindcss')
const temporaryDirectory = await mkdtemp(
  path.join(os.tmpdir(), 'orbit-image-edit-browser-')
)
let browser
let page
try {
  const builder = await createRsbuild({
    cwd: webDirectory,
    rsbuildConfig: {
      plugins: [pluginTailwindcss({ optimize: false })],
      source: {
        entry: {
          edit: path.join(
            webDirectory,
            'src/features/image-studio/components/__tests__/continuous-edit.browser.tsx'
          ),
        },
      },
      resolve: { alias: { '@': path.join(webDirectory, 'src') } },
      output: {
        distPath: { root: temporaryDirectory, js: '.', jsAsync: '.', css: '.' },
        filename: { js: '[name].js', css: '[name].css' },
      },
      performance: {
        buildCache: false,
        chunkSplit: { strategy: 'all-in-one' },
      },
      tools: {
        swc: { jsc: { transform: { react: { runtime: 'automatic' } } } },
        rspack: {
          output: { library: { name: 'imageEditFixture', type: 'window' } },
        },
      },
    },
  })
  await builder.build()
  browser = await chromium.launch({
    headless: true,
    channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome',
  })
  page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== 'https://image-edit.test') return route.abort()
    if (url.pathname === '/') {
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/edit.css"></head><body></body></html>',
      })
    }
    const name = path.basename(url.pathname)
    if (!name.endsWith('.js') && !name.endsWith('.css')) return route.abort()
    try {
      return route.fulfill({
        contentType: name.endsWith('.css')
          ? 'text/css'
          : 'application/javascript; charset=utf-8',
        body: await readFile(path.join(temporaryDirectory, name)),
      })
    } catch {
      return route.abort()
    }
  })
  const mount = async () => {
    await page.addScriptTag({ url: 'https://image-edit.test/edit.js' })
    await page.evaluate(() => window.imageEditFixture.mount())
    await page
      .getByRole('heading', { name: 'Image studio workspace' })
      .waitFor()
  }
  await page.goto('https://image-edit.test/')
  await mount()
  const submit = async (prompt, count) => {
    await page
      .getByRole('textbox', { name: 'Prompt', exact: true })
      .fill(prompt)
    await page
      .getByRole('button', { name: 'Generate image', exact: true })
      .click()
    await page.waitForFunction(
      (count) => window.imageEditFixture.calls.length === count,
      count
    )
    await page.waitForFunction(
      () => document.querySelector('textarea')?.value === ''
    )
    await page.waitForFunction(
      () => document.querySelector('aside button img') !== null
    )
  }
  const edit = async () => {
    await page.getByRole('button', { name: 'Edit image', exact: true }).click()
    await page.getByAltText('Reference image', { exact: true }).waitFor()
  }
  await submit('Keep the red logo', 1)
  await edit()
  await submit('Blue sky', 2)
  await edit()
  await submit('Snow', 3)
  await page
    .getByRole('button', { name: 'View image version 1', exact: true })
    .click()
  assert.equal(
    await page.getByAltText('Reference image', { exact: true }).count(),
    0
  )
  await edit()
  await submit('Watercolor', 4)
  const calls = await page.evaluate(() => window.imageEditFixture.calls)
  assert.deepEqual(
    calls.map((call) => call.context?.map((turn) => turn.prompt)),
    [
      undefined,
      ['Keep the red logo'],
      ['Keep the red logo', 'Blue sky'],
      ['Keep the red logo'],
    ]
  )
  assert.equal(calls[1].referenceHash, calls[0].resultHash)
  assert.equal(calls[2].referenceHash, calls[1].resultHash)
  assert.equal(calls[3].referenceHash, calls[0].resultHash)
  await page.waitForFunction(
    () => document.querySelectorAll('aside button img').length === 1
  )
  assert.equal(
    await page.getByRole('button', { name: /^View image version / }).count(),
    4
  )
  await page.reload()
  await mount()
  await page
    .getByRole('button', { name: 'View saved image: Watercolor', exact: true })
    .click()
  await page
    .getByRole('button', { name: 'View image version 3', exact: true })
    .click()
  await edit()
  await page
    .getByRole('button', { name: 'View image version 1', exact: true })
    .click()
  await submit('Add a bird', 1)
  const [restored] = await page.evaluate(() => window.imageEditFixture.calls)
  assert.deepEqual(
    restored.context.map((turn) => turn.prompt),
    ['Keep the red logo', 'Blue sky', 'Snow']
  )
  assert.equal(restored.referenceHash, calls[2].resultHash)
  assert.equal(await page.locator('aside button img').count(), 1)
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 1056
    canvas.height = 1408
    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, 'image/png')
    )
    await window.imageEditFixture.saveImageHistoryItem({
      id: 'legacy-portrait',
      generationId: 'legacy-portrait',
      ownerId: 47,
      createdAt: 1,
      blob,
      aspect: 'xiaohongshu',
      width: 1056,
      height: 1408,
      size: '1056×1408 PNG',
      model: 'gpt-image-2',
      prompt: 'Legacy portrait',
    })
  })
  await page.reload()
  await mount()
  await page
    .getByRole('button', {
      name: 'View saved image: Legacy portrait',
      exact: true,
    })
    .click()
  await edit()
  assert.equal(
    await page
      .getByRole('button', { name: 'Image size: 2:3', exact: true })
      .count(),
    1
  )
  // The prompt action is part of the result action row, immediately after Edit.
  const promptAction = page.getByRole('button', {
    name: 'View image prompt',
    exact: true,
  })
  const editAction = page.getByRole('button', {
    name: 'Edit image',
    exact: true,
  })
  const editBox = await editAction.boundingBox()
  const promptBox = await promptAction.boundingBox()
  assert.ok(promptBox.x > editBox.x)
  assert.ok(Math.abs(promptBox.y - editBox.y) < 2)
  await promptAction.click()
  await page
    .getByRole('dialog')
    .getByText('Legacy portrait', { exact: true })
    .waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })

  // Append to an explicitly selected base, then delete only the extra image.
  const dataUrls = await page.evaluate(() =>
    Array.from({ length: 8 }, (_, index) => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 64
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = `hsl(${index * 40} 80% 50%)`
      ctx.fillRect(0, 0, 64, 64)
      return canvas.toDataURL('image/png').split(',')[1]
    })
  )
  const uploads = dataUrls.map((data, index) => ({
    name: `reference-${index}.png`,
    mimeType: 'image/png',
    buffer: Buffer.from(data, 'base64'),
  }))
  const upload = page.locator('input[type=file]')
  assert.equal(await upload.getAttribute('multiple'), '')
  await upload.setInputFiles([uploads[0]])
  await page.waitForFunction(
    () => document.querySelectorAll('img[alt="Reference image"]').length === 2
  )
  await page
    .getByRole('button', { name: /^Remove (reference|editing base) image/ })
    .nth(1)
    .click()
  assert.equal(
    await page.getByAltText('Reference image', { exact: true }).count(),
    1
  )
  await upload.setInputFiles([uploads[1]])
  await page.waitForFunction(
    () => document.querySelectorAll('img[alt="Reference image"]').length === 2
  )
  await submit('Apply the reference palette', 1)
  const appended = (await page.evaluate(() => window.imageEditFixture.calls))[0]
  assert.equal(appended.referenceHashes.length, 2)
  assert.deepEqual(
    appended.context.map((turn) => turn.prompt),
    ['Legacy portrait']
  )

  // Eight plain references: no visible numbering, upper-right remove buttons,
  // no inner focus border, responsive in both themes.
  await upload.setInputFiles(uploads)
  await page.waitForFunction(
    () => document.querySelectorAll('img[alt="Reference image"]').length === 8
  )
  const removeNames = await page
    .getByRole('button', { name: /^Remove reference image / })
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute('aria-label'))
    )
  assert.equal(new Set(removeNames).size, 8)
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 })
    for (const dark of [false, true]) {
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle('dark', dark),
        dark
      )
      await page.getByRole('textbox', { name: 'Prompt', exact: true }).focus()
      const layout = await page.evaluate(() => {
        const input = document.querySelector('textarea')
        const style = getComputedStyle(input)
        const composer = input.closest('[data-image-studio-composer]')
        const references = [
          ...composer.querySelectorAll('img[alt="Reference image"]'),
        ].map((image) => {
          const thumbnail = image.getBoundingClientRect()
          const button = image.parentElement
            .querySelector('button')
            .getBoundingClientRect()
          return {
            right: thumbnail.right - button.right,
            top: button.top - thumbnail.top,
            text: image.parentElement.textContent,
          }
        })
        return {
          outline: style.outlineStyle,
          border: style.borderTopWidth,
          radius: getComputedStyle(composer).borderRadius,
          overflow: document.body.scrollWidth > innerWidth,
          references,
          versionLabels: [
            ...document.querySelectorAll(
              'button[aria-label^="View image version "]'
            ),
          ].map((button) => button.textContent),
        }
      })
      assert.equal(layout.outline, 'none')
      assert.equal(layout.border, '0px')
      assert.ok(parseFloat(layout.radius) > 0)
      assert.equal(layout.overflow, false)
      assert.ok(
        layout.references.every(
          (item) =>
            Math.abs(item.right) < 2 &&
            Math.abs(item.top) < 2 &&
            item.text.trim() === ''
        )
      )
      assert.ok(layout.versionLabels.every((text) => text.trim() === ''))
      if (process.env.IMAGE_UI_SCREENSHOT_DIRECTORY) {
        await page.screenshot({
          path: path.join(
            process.env.IMAGE_UI_SCREENSHOT_DIRECTORY,
            `references-${width}-${dark ? 'dark' : 'light'}.png`
          ),
          fullPage: true,
        })
      }
    }
  }
  await page
    .getByRole('button', { name: 'Remove reference image 4', exact: true })
    .focus()
  await page.keyboard.press('Enter')
  assert.equal(
    await page.getByAltText('Reference image', { exact: true }).count(),
    7
  )
  assert.deepEqual(errors, [])
  console.log(
    'PASS: edit ancestry, ordered multi-reference upload, selective removal, prompt action, borderless focus and mobile/desktop themes; model requests=0'
  )
} catch (error) {
  if (page) {
    console.error(
      'Local fixture state:',
      (await page.locator('body').innerText()).slice(0, 2000)
    )
  }
  throw error
} finally {
  await browser?.close()
  await rm(temporaryDirectory, { recursive: true, force: true })
}
