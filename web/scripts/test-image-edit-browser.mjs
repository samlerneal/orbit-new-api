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
  const verifyTheme = async (dark) => {
    await page.evaluate(
      (dark) => window.imageEditFixture.changeTheme(dark),
      dark
    )
    await page.waitForFunction(
      (dark) => document.documentElement.classList.contains('dark') === dark,
      dark
    )
    await page.evaluate(async () => {
      // Wait for the real stylesheet's finite color transitions, not a fixed
      // delay or a test-only CSS override. Otherwise light text can be captured
      // over the already-light page during an in-progress dark-to-light switch.
      await new Promise(requestAnimationFrame)
      await Promise.all(
        document
          .getAnimations()
          .filter(
            (animation) =>
              animation.effect?.getComputedTiming().iterations !== Infinity
          )
          .map((animation) => animation.finished.catch(() => undefined))
      )
    })
    assert.equal(await page.locator('[data-image-studio-page]').count(), 1)
    const contrast = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      const context = canvas.getContext('2d', { willReadFrequently: true })
      const rgba = (color) => {
        context.clearRect(0, 0, 1, 1)
        context.fillStyle = color
        context.fillRect(0, 0, 1, 1)
        return [...context.getImageData(0, 0, 1, 1).data].map(
          (value) => value / 255
        )
      }
      const over = (foreground, background) =>
        foreground
          .slice(0, 3)
          .map(
            (value, index) =>
              value * foreground[3] + background[index] * (1 - foreground[3])
          )
      const luminance = (rgb) =>
        rgb
          .map((value) =>
            value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
          )
          .reduce(
            (sum, value, index) =>
              sum + value * [0.2126, 0.7152, 0.0722][index],
            0
          )
      return [
        ...document.querySelectorAll(
          '[data-image-studio-page] header button,[data-image-studio-actions] button,[data-image-studio-actions] a,[data-image-studio-config] select,[data-image-studio-config] input:not([type=file]),aside>button,[data-image-history-actions] button,[data-image-history-actions] a'
        ),
      ]
        .filter(
          (element) =>
            !element.disabled &&
            element.getAttribute('aria-disabled') !== 'true' &&
            element.getBoundingClientRect().width > 0
        )
        .map((element) => {
          const ancestors = []
          for (
            let current = element;
            current;
            current = current.parentElement
          ) {
            ancestors.unshift(current)
          }
          let background = [1, 1, 1]
          for (const ancestor of ancestors) {
            background = over(
              rgba(getComputedStyle(ancestor).backgroundColor),
              background
            )
          }
          const foreground = over(
            rgba(getComputedStyle(element).color),
            background
          )
          const light = luminance(foreground),
            dark = luminance(background)
          return {
            name:
              element.getAttribute('aria-label') ||
              element.textContent.trim() ||
              element.value,
            ratio:
              (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05),
            minimum:
              element.querySelector('svg') && !element.textContent.trim()
                ? 3
                : 4.5,
            background: getComputedStyle(element).backgroundColor,
            foreground: getComputedStyle(element).color,
          }
        })
    })
    assert.ok(
      contrast.every((control) => control.ratio >= control.minimum),
      JSON.stringify({ dark, contrast }, null, 2)
    )
    console.log(
      `Theme ${dark ? 'dark' : 'light'}: ${contrast.length} visible enabled controls meet text/icon contrast; one workspace`
    )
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
    await page.getByAltText('Generated image', { exact: true }).waitFor()
  }
  const edit = async () => {
    await page.getByRole('button', { name: 'Edit image', exact: true }).click()
    await page.getByAltText('Reference image', { exact: true }).waitFor()
  }
  await submit('Keep the red logo', 1)
  assert.equal(await page.locator('[data-image-studio-filmstrip]').count(), 0)
  assert.equal(
    await page
      .locator('aside')
      .getByRole('button', { name: 'Next image', exact: true })
      .count(),
    0
  )
  assert.equal(
    await page
      .locator('[data-image-studio-actions]')
      .locator('button,a')
      .count(),
    5
  )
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
    .getByRole('button', { name: 'View saved image: 1024 × 1024', exact: true })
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
      name: 'View saved image: 1056 × 1408',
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
  for (const width of [1440, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 })
    for (const dark of [false, true]) {
      await verifyTheme(dark)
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
        await page.locator('[data-image-studio-page]').screenshot({
          path: path.join(
            process.env.IMAGE_UI_SCREENSHOT_DIRECTORY,
            `references-${width}-${dark ? 'dark' : 'light'}.png`
          ),
          animations: 'disabled',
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
  // Independent album cursors and five aligned actions in the actual history UI.
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page
    .getByRole('button', { name: /^Remove (reference|editing base) image/ })
    .evaluateAll((buttons) => buttons.forEach((button) => button.click()))
  const sideAlbum = page.locator('aside [data-image-album-preview]').last()
  const mainBefore = await page
    .getByAltText('Generated image', { exact: true })
    .getAttribute('src')
  await sideAlbum
    .getByRole('button', { name: 'Next image', exact: true })
    .click()
  const sideBefore = await sideAlbum.locator('img').getAttribute('src')
  assert.equal(
    await page
      .getByAltText('Generated image', { exact: true })
      .getAttribute('src'),
    mainBefore
  )
  await page
    .getByRole('button', { name: 'View all history', exact: true })
    .click()
  assert.equal(await page.locator('[data-image-studio-composer]').count(), 0)
  assert.equal(
    await page
      .locator('[data-image-history-list]')
      .getByText('Legacy portrait', { exact: true })
      .count(),
    0
  )
  for (const width of [320, 390, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 })
    for (const dark of [false, true]) {
      await verifyTheme(dark)
      const cards = await page
        .locator('[data-image-history-actions]')
        .evaluateAll((rows) =>
          rows.map((row) => {
            const buttons = [...row.querySelectorAll('button,a')].map(
              (button) => button.getBoundingClientRect()
            )
            return {
              count: buttons.length,
              aligned: buttons.every(
                (box) => Math.abs(box.y - buttons[0].y) < 2
              ),
              contained: buttons.every(
                (box) => box.right <= row.getBoundingClientRect().right + 1
              ),
            }
          })
        )
      assert.ok(
        cards.every(
          (card) => card.count === 5 && card.aligned && card.contained
        )
      )
      assert.equal(
        await page.evaluate(() => document.body.scrollWidth > innerWidth),
        false
      )
      if (process.env.IMAGE_UI_SCREENSHOT_DIRECTORY) {
        await page.locator('[data-image-studio-page]').screenshot({
          path: path.join(
            process.env.IMAGE_UI_SCREENSHOT_DIRECTORY,
            `gallery-${width}-${dark ? 'dark' : 'light'}.png`
          ),
          animations: 'disabled',
        })
      }
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page
    .locator('[data-image-history-list] article')
    .last()
    .getByRole('button', { name: 'Next image', exact: true })
    .click()
  assert.equal(await sideAlbum.locator('img').getAttribute('src'), sideBefore)
  await sideAlbum.locator('button').first().click()
  assert.equal(await page.locator('[data-image-studio-composer]').count(), 1)
  await page.getByRole('button', { name: 'New creation', exact: true }).click()
  await page.getByRole('button', { name: /^Image size:/ }).click()
  await page.getByRole('button', { name: /^Landscape\s*3:2$/ }).click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await submit('Wide image', 2)
  assert.equal(await page.locator('[data-image-studio-filmstrip]').count(), 0)
  for (const width of [320, 390, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 })
    for (const dark of [false, true]) {
      await verifyTheme(dark)
      const bounds = await page.evaluate(() => {
        const image = document.querySelector('img[alt="Generated image"]')
        const hero = image.parentElement.getBoundingClientRect()
        const picture = image.getBoundingClientRect()
        const actions = document
          .querySelector('[data-image-studio-actions]')
          .getBoundingClientRect()
        const composer = document
          .querySelector('[data-image-studio-composer]')
          .getBoundingClientRect()
        return {
          fit: getComputedStyle(image).objectFit,
          size: image.naturalWidth / image.naturalHeight,
          fills:
            Math.abs(hero.height - picture.height) < 1 &&
            Math.abs(hero.width - picture.width) < 1,
          actionsNearComposer: composer.top - actions.bottom <= 24,
          overflow: document.body.scrollWidth > innerWidth,
        }
      })
      assert.deepEqual(bounds, {
        fit: 'contain',
        size: 1.5,
        fills: true,
        actionsNearComposer: true,
        overflow: false,
      })
      if (process.env.IMAGE_UI_SCREENSHOT_DIRECTORY) {
        await page.locator('[data-image-studio-page]').screenshot({
          path: path.join(
            process.env.IMAGE_UI_SCREENSHOT_DIRECTORY,
            `landscape-${width}-${dark ? 'dark' : 'light'}.png`
          ),
          animations: 'disabled',
        })
      }
    }
  }

  // Recoverable runner: pause before delivery, full draft editing, remaining-only
  // continuation, and reload interruption. There are no network/model requests.
  await page.reload()
  await page.addScriptTag({ url: 'https://image-edit.test/edit.js' })
  await page.evaluate(() => window.imageEditFixture.mountRecoverable())
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true })
  await prompt.fill('Original multi-image prompt')
  await page.getByRole('textbox', { name: 'Quantity', exact: true }).fill('3')
  await page.locator('input[type=file]').setInputFiles(uploads.slice(0, 2))
  await page
    .getByRole('button', { name: 'Generate image', exact: true })
    .click()
  await page.waitForFunction(() => window.imageEditFixture.tasks.length === 1)
  assert.equal(await prompt.inputValue(), '')
  assert.equal(
    await page.getByAltText('Reference image', { exact: true }).count(),
    0
  )
  assert.equal(
    await page.getByAltText('Generated image', { exact: true }).count(),
    0
  )
  await page.getByText('Generating image 1 of 3', { exact: true }).waitFor()
  await page.evaluate(() =>
    window.imageEditFixture.completeTask(window.imageEditFixture.tasks[0].id)
  )
  await page.waitForFunction(() => window.imageEditFixture.tasks.length === 2)
  await page.evaluate(() => window.imageEditFixture.holdCancellation())
  await page.getByRole('button', { name: 'Pause batch', exact: true }).click()
  await page.getByText('Paused', { exact: true }).waitFor()
  await page.waitForFunction(
    () =>
      document.querySelector('textarea')?.value ===
      'Original multi-image prompt'
  )
  assert.equal(await prompt.inputValue(), 'Original multi-image prompt')
  assert.equal(
    await page.getByAltText('Reference image', { exact: true }).count(),
    2
  )
  assert.equal(
    await page.getByRole('button', { name: 'End batch', exact: true }).count(),
    0
  )
  await page.getByText('Generated 1 of 3 images.', { exact: true }).waitFor()
  const continueButton = page.getByRole('button', {
    name: 'Continue',
    exact: true,
  })
  assert.equal(await continueButton.getAttribute('aria-disabled'), 'true')
  assert.equal(await prompt.isEditable(), true)
  assert.equal(
    await page
      .getByRole('textbox', { name: 'Quantity', exact: true })
      .isEditable(),
    true
  )
  // The click is intentionally delivered despite aria-disabled: the handler
  // must also refuse it, and no model request may be queued for later.
  await continueButton.dispatchEvent('click')
  assert.equal(
    await page.evaluate(() => window.imageEditFixture.tasks.length),
    2
  )
  await page.evaluate(() => window.imageEditFixture.finishCancellation())
  await page.waitForFunction(
    () =>
      document
        .querySelector('button[aria-label="Continue"]')
        ?.getAttribute('aria-disabled') !== 'true'
  )
  assert.equal(
    await page.evaluate(() => window.imageEditFixture.tasks.length),
    2
  )
  // Unchanged Continue requests only the two remaining images.
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.waitForFunction(() => window.imageEditFixture.tasks.length === 3)
  await page.evaluate(() =>
    window.imageEditFixture.completeTask(window.imageEditFixture.tasks[2].id)
  )
  await page.waitForFunction(() => window.imageEditFixture.tasks.length === 4)
  await page.getByRole('button', { name: 'Pause batch', exact: true }).click()
  await page.getByText('Paused', { exact: true }).waitFor()
  // All editable settings, including references and count, replace the remainder.
  await prompt.fill('Revised portrait')
  await page.getByRole('textbox', { name: 'Quantity', exact: true }).fill('1')
  await page
    .getByRole('button', { name: 'Remove reference image 1', exact: true })
    .click()
  await page
    .getByRole('button', { name: 'Image size: 1:1', exact: true })
    .click()
  await page.getByRole('button', { name: /^Portrait\s*2:3$/ }).click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.waitForFunction(() => window.imageEditFixture.tasks.length === 5)
  await page.getByText('Generating image', { exact: true }).waitFor()
  const revised = await page.evaluate(() =>
    window.imageEditFixture.tasks.at(-1)
  )
  assert.equal(revised.prompt, 'Revised portrait')
  assert.equal(revised.aspect, 'portrait')
  assert.equal(revised.references, 1)
  await page.evaluate(() =>
    window.imageEditFixture.completeTask(window.imageEditFixture.tasks[4].id)
  )
  await page.getByAltText('Generated image', { exact: true }).waitFor()
  assert.equal(
    await page.evaluate(() => window.imageEditFixture.tasks.length),
    5
  )
  assert.equal(
    await page.locator('aside [data-image-album-preview]').count(),
    1
  )
  assert.equal(
    await page.getByRole('button', { name: /^View image version / }).count(),
    3
  )

  for (const width of [320, 390, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 })
    for (const dark of [false, true]) {
      await verifyTheme(dark)
      const layout = await page.evaluate(() => {
        const rect = (selector) =>
          document.querySelector(selector).getBoundingClientRect()
        const hero = rect('[data-image-studio-hero]')
        const picture = rect('img[alt="Generated image"]')
        const actions = rect('[data-image-studio-actions]')
        const filmstrip = rect('[data-image-studio-filmstrip]')
        const composer = rect('[data-image-studio-composer]')
        const field = rect('[data-image-studio-prompt-field]')
        const counter = rect('[data-image-studio-counter]')
        return {
          overflow: document.body.scrollWidth > innerWidth,
          fills:
            Math.abs(hero.width - picture.width) < 1 &&
            Math.abs(hero.height - picture.height) < 1,
          noOverlap:
            picture.bottom <= actions.top &&
            actions.bottom <= filmstrip.top &&
            filmstrip.bottom <= composer.top,
          counterInside:
            counter.right <= field.right &&
            counter.bottom <= field.bottom &&
            counter.top >= field.top,
        }
      })
      assert.deepEqual(layout, {
        overflow: false,
        fills: true,
        noOverlap: true,
        counterInside: true,
      })
      if (process.env.IMAGE_UI_SCREENSHOT_DIRECTORY) {
        await page.locator('[data-image-studio-page]').screenshot({
          path: path.join(
            process.env.IMAGE_UI_SCREENSHOT_DIRECTORY,
            `portrait-${width}-${dark ? 'dark' : 'light'}.png`
          ),
          animations: 'disabled',
        })
      }
    }
  }
  // A selected editing base and extra reference both survive an unexpected exit.
  await page.getByRole('button', { name: 'Edit image', exact: true }).click()
  await page.getByAltText('Reference image', { exact: true }).waitFor()
  await page.locator('input[type=file]').setInputFiles([uploads[2]])
  await prompt.fill('Reload retained base')
  await page
    .getByRole('button', { name: 'Generate image', exact: true })
    .click()
  await page.waitForFunction(() => window.imageEditFixture.tasks.length === 6)
  await page.reload()
  await page.addScriptTag({ url: 'https://image-edit.test/edit.js' })
  await page.evaluate(() => window.imageEditFixture.mountRecoverable())
  await page
    .getByText('Previous image generation was interrupted', { exact: true })
    .waitFor()
  await page.getByText('Resume to continue', { exact: true }).waitFor()
  assert.equal(await prompt.inputValue(), 'Reload retained base')
  assert.equal(
    await page.getByAltText('Reference image', { exact: true }).count(),
    2
  )
  assert.equal(
    await page
      .getByRole('button', { name: 'Remove editing base image', exact: true })
      .count(),
    1
  )
  assert.equal(
    await page.evaluate(() => window.imageEditFixture.tasks.length),
    0
  )
  // Removing every reference while paused must survive real IndexedDB loading
  // and resume as a text-only task instead of rejecting the empty array.
  await page
    .getByRole('button', { name: 'Remove editing base image', exact: true })
    .click()
  await page
    .getByRole('button', { name: 'Remove reference image 1', exact: true })
    .click()
  await prompt.fill('Text-only after removing all references')
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.waitForFunction(() => window.imageEditFixture.tasks.length === 1)
  assert.equal(
    await page.evaluate(() => window.imageEditFixture.tasks[0].references),
    0
  )
  assert.equal(
    await page.evaluate(() => window.imageEditFixture.tasks[0].context),
    undefined
  )
  await page.evaluate(() =>
    window.imageEditFixture.completeTask(window.imageEditFixture.tasks[0].id)
  )
  await page.getByAltText('Generated image', { exact: true }).waitFor()
  const canvases = [
    ['square', 'Square image', '1:1', 1024, 1024],
    ['landscape', 'Landscape', '3:2', 1536, 1024],
    ['portrait', 'Portrait', '2:3', 1024, 1536],
    ['landscape_4_3', 'Landscape', '4:3', 1024, 768],
    ['portrait_3_4', 'Portrait', '3:4', 768, 1024],
    ['landscape_16_9', 'Landscape', '16:9', 1280, 720],
    ['portrait_9_16', 'Portrait', '9:16', 720, 1280],
  ]
  // Both themes and short mobile viewports retain all seven controls and an
  // accessible, scrollable dialog footer without horizontal overflow.
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 640 })
    for (const dark of [false, true]) {
      await verifyTheme(dark)
      await page.getByRole('button', { name: /^Image size:/ }).click()
      const dialog = page.getByRole('dialog', { name: 'Set image size' })
      await dialog.waitFor()
      assert.equal(await dialog.locator('button[aria-pressed]').count(), 8)
      for (const [, label, ratio, expectedWidth, expectedHeight] of canvases) {
        await dialog
          .getByRole('button', { name: new RegExp(`^${label}\\s*${ratio}$`) })
          .click()
        assert.equal(
          await dialog.locator('[data-size-result]').innerText(),
          `Will use\n${expectedWidth} × ${expectedHeight}`
        )
      }
      const geometry = await dialog.evaluate((element) => {
        const bounds = element.getBoundingClientRect()
        return {
          inside:
            bounds.left >= 0 &&
            bounds.right <= innerWidth &&
            bounds.top >= 0 &&
            bounds.bottom <= innerHeight,
          horizontalOverflow: element.scrollWidth > element.clientWidth,
          labelsInside: [
            ...element.querySelectorAll('button[aria-pressed]'),
          ].every((button) => {
            const bounds = button.getBoundingClientRect()
            const label = button.children[1].getBoundingClientRect()
            return label.left >= bounds.left && label.right <= bounds.right
          }),
        }
      })
      assert.deepEqual(geometry, {
        inside: true,
        horizontalOverflow: false,
        labelsInside: true,
      })
      if (process.env.IMAGE_UI_SCREENSHOT_DIRECTORY) {
        await dialog.screenshot({
          path: path.join(
            process.env.IMAGE_UI_SCREENSHOT_DIRECTORY,
            `seven-canvases-${width}-${dark ? 'dark' : 'light'}.png`
          ),
          animations: 'disabled',
        })
      }
      await dialog.getByRole('button', { name: /^Automatic/ }).click()
      assert.equal(
        await dialog
          .getByRole('button', { name: 'Confirm', exact: true })
          .isDisabled(),
        true
      )
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    }
  }
  // New canvases survive actual generation, browser history reuse, editing,
  // pause + reload recovery, and a second explicitly continued request.
  for (const [
    aspect,
    label,
    ratio,
    expectedWidth,
    expectedHeight,
  ] of canvases.slice(3)) {
    await page
      .getByRole('button', { name: 'New creation', exact: true })
      .click()
    await page.getByRole('button', { name: /^Image size:/ }).click()
    await page
      .getByRole('dialog')
      .getByRole('button', { name: new RegExp(`^${label}\\s*${ratio}$`) })
      .click()
    await page.getByRole('button', { name: 'Confirm', exact: true }).click()
    await prompt.fill(`Canvas ${aspect}`)
    const before = await page.evaluate(
      () => window.imageEditFixture.tasks.length
    )
    await page
      .getByRole('button', { name: 'Generate image', exact: true })
      .click()
    await page.waitForFunction(
      (count) => window.imageEditFixture.tasks.length === count + 1,
      before
    )
    assert.equal(
      await page.evaluate(() => window.imageEditFixture.tasks.at(-1).aspect),
      aspect
    )
    await page.evaluate(() =>
      window.imageEditFixture.completeTask(
        window.imageEditFixture.tasks.at(-1).id
      )
    )
    const picture = page.getByAltText('Generated image', { exact: true })
    await picture.waitFor()
    assert.deepEqual(
      await picture.evaluate((image) => ({
        width: image.naturalWidth,
        height: image.naturalHeight,
      })),
      { width: expectedWidth, height: expectedHeight }
    )
    await page
      .getByRole('button', { name: 'Reuse prompt and settings', exact: true })
      .click()
    assert.equal(await prompt.inputValue(), `Canvas ${aspect}`)
    assert.equal(
      await page
        .getByRole('button', { name: `Image size: ${ratio}`, exact: true })
        .count(),
      1
    )
    await page.getByRole('button', { name: 'Edit image', exact: true }).click()
    await prompt.fill(`Edit ${aspect}`)
    await page
      .getByRole('button', { name: 'Generate image', exact: true })
      .click()
    await page.waitForFunction(
      (count) => window.imageEditFixture.tasks.length === count + 2,
      before
    )
    await page.getByRole('button', { name: 'Pause batch', exact: true }).click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Continue"]')
          ?.getAttribute('aria-disabled') !== 'true'
    )
    await page.reload()
    await page.addScriptTag({ url: 'https://image-edit.test/edit.js' })
    await page.evaluate(() => window.imageEditFixture.mountRecoverable())
    await page.getByText('Paused', { exact: true }).waitFor()
    await page
      .getByRole('button', { name: `Image size: ${ratio}`, exact: true })
      .waitFor()
    assert.equal(await prompt.inputValue(), `Edit ${aspect}`)
    assert.equal(
      await page.getByAltText('Reference image', { exact: true }).count(),
      1
    )
    assert.equal(
      await page.evaluate(() => window.imageEditFixture.tasks.length),
      0
    )
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.waitForFunction(() => window.imageEditFixture.tasks.length === 1)
    const resumed = await page.evaluate(() => window.imageEditFixture.tasks[0])
    assert.equal(resumed.aspect, aspect)
    assert.deepEqual(resumed.context, [{ prompt: `Canvas ${aspect}`, aspect }])
    await page.evaluate(() =>
      window.imageEditFixture.completeTask(window.imageEditFixture.tasks[0].id)
    )
    await picture.waitFor()
  }
  assert.deepEqual(errors, [])
  console.log(
    'PASS: seven canvas selections, four new canvas delivery/reuse/edit/pause/reload paths, 8 references, interruption, independent albums and 320/390/1024/1440 dark/light geometry; model requests=0'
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
