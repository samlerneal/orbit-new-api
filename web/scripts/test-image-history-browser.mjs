/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.
*/
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Use an existing Playwright installation; this test never calls a model API.
const webDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
)
const requireFromWeb = createRequire(path.join(webDirectory, 'package.json'))
const { chromium } = requireFromWeb(
  process.env.PLAYWRIGHT_MODULE_PATH || 'playwright'
)
const { createRsbuild } = requireFromWeb('@rsbuild/core')
const temporaryDirectory = await mkdtemp(
  path.join(os.tmpdir(), 'orbit-image-history-browser-')
)
let browser

try {
  const rsbuild = await createRsbuild({
    cwd: webDirectory,
    rsbuildConfig: {
      source: {
        entry: {
          batch: path.join(
            webDirectory,
            'src/features/image-studio/lib/image-batch-storage.ts'
          ),
          history: path.join(
            webDirectory,
            'src/features/image-studio/lib/image-history.ts'
          ),
        },
      },
      output: {
        distPath: { root: temporaryDirectory, js: '.' },
        filename: { js: '[name].js' },
      },
      performance: {
        buildCache: false,
        chunkSplit: { strategy: 'all-in-one' },
      },
      tools: {
        rspack: {
          output: { library: { name: '[name]Test', type: 'window' } },
        },
      },
    },
  })
  await rsbuild.build()
  browser = await chromium.launch({
    headless: true,
    channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome',
  })
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/*', (route) => {
    if (route.request().url() !== 'https://image-history.test/') {
      return route.abort()
    }
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' })
  })
  await page.goto('https://image-history.test/')
  await page.addScriptTag({ path: path.join(temporaryDirectory, 'history.js') })
  await page.addScriptTag({ path: path.join(temporaryDirectory, 'batch.js') })

  const results = await page.evaluate(async () => {
    const history = window.historyTest
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1024
    canvas.getContext('2d').fillRect(0, 0, 1024, 1024)
    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, 'image/png')
    )
    const item = (id, ownerId, image = blob) => ({
      id: `${ownerId}-${id}`,
      generationId: `${id}`,
      ownerId,
      createdAt: id + 1,
      blob: image,
      aspect: 'square',
      width: 1024,
      height: 1024,
      size: '1024×1024 PNG',
      model: 'gpt-image-2',
      prompt: 'Local history regression fixture',
    })
    for (let index = 0; index < 21; index++) {
      await history.saveImageHistoryItem(item(index, 47))
    }
    const overTwenty = await history.loadImageHistory(47)
    const paddedBlob = new Blob(
      [blob, new Uint8Array(18 * 1024 * 1024 - blob.size)],
      { type: 'image/png' }
    )
    for (let index = 0; index < 6; index++) {
      await history.saveImageHistoryItem(item(index, 48, paddedBlob))
    }
    const overHundredMiB = await history.loadImageHistory(48)

    // The unique generation index must deduplicate concurrent saves atomically.
    await Promise.all([
      history.saveImageHistoryItem(item(30, 47)),
      history.saveImageHistoryItem({ ...item(30, 47), id: 'duplicate-30' }),
    ])
    const deduplicated = await history.loadImageHistory(47)
    await history.deleteImageHistoryItem(48, '47-0')
    const otherOwnerDelete = await history.loadImageHistory(47)

    // Simulate the browser refusing a new write, not the storage implementation.
    const originalAdd = IDBObjectStore.prototype.add
    const originalPut = IDBObjectStore.prototype.put
    let storageError = ''
    try {
      for (const method of ['add', 'put']) {
        const original = IDBObjectStore.prototype[method]
        IDBObjectStore.prototype[method] = function (value, ...args) {
          if (this.name === 'images' && value.id === '47-31') {
            throw new DOMException('Storage full', 'QuotaExceededError')
          }
          return original.call(this, value, ...args)
        }
      }
      await history.saveImageHistoryItem(item(31, 47))
    } catch (error) {
      storageError = error.name
    } finally {
      IDBObjectStore.prototype.add = originalAdd
      IDBObjectStore.prototype.put = originalPut
    }
    const afterStorageFailure = await history.loadImageHistory(47)
    const lineage = {
      seriesId: 'editing-series',
      parentId: 'selected-version',
      context: [
        { prompt: 'Keep the red logo', aspect: 'square' },
        { prompt: 'Blue sky', aspect: 'square' },
      ],
    }
    await history.saveImageHistoryItem({
      ...item(40, 49),
      prompt: 'Blue sky',
      lineage,
    })
    await window.batchTest.saveImageBatch(
      {
        version: 1,
        ownerId: 49,
        device: crypto.randomUUID(),
        prompt: 'Blue sky',
        aspect: 'square',
        total: 2,
        completedIds: [],
        fundingRevision: '0',
        reference: new File([blob], 'reference.png', { type: 'image/png' }),
        lineage,
      },
      49
    )
    const editingBatch = await window.batchTest.loadImageBatch(49)
    await window.batchTest.saveImageBatch(
      {
        ...editingBatch,
        ownerId: 50,
        reference: [
          new File(['first-reference'], 'first.png', { type: 'image/png' }),
          new File(['second-reference'], 'second.png', { type: 'image/png' }),
        ],
      },
      50
    )
    return {
      overTwenty: overTwenty.map((entry) => entry.id),
      largeCount: overHundredMiB.length,
      largeBytes: overHundredMiB.reduce(
        (sum, entry) => sum + entry.blob.size,
        0
      ),
      deduplicated: deduplicated.map((entry) => entry.id),
      otherOwnerDelete: otherOwnerDelete.map((entry) => entry.id),
      storageError,
      afterStorageFailure: afterStorageFailure.map((entry) => entry.id),
    }
  })
  assert.equal(results.overTwenty.length, 21)
  assert.equal(results.overTwenty.at(-1), '47-0')
  assert.equal(results.largeCount, 6)
  assert.equal(results.largeBytes, 108 * 1024 * 1024)
  assert.equal(results.deduplicated.length, 22)
  assert.deepEqual(results.otherOwnerDelete, results.deduplicated)
  assert.equal(results.storageError, 'QuotaExceededError')
  assert.deepEqual(results.afterStorageFailure, results.deduplicated)

  await page.reload()
  await page.addScriptTag({ path: path.join(temporaryDirectory, 'history.js') })
  const afterReload = await page.evaluate(async () =>
    (await window.historyTest.loadImageHistory(47)).map((item) => item.id)
  )
  assert.deepEqual(afterReload, results.deduplicated)
  await page.addScriptTag({ path: path.join(temporaryDirectory, 'batch.js') })
  const editingAfterReload = await page.evaluate(async () => {
    const [image] = await window.historyTest.loadImageHistory(49)
    const batch = await window.batchTest.loadImageBatch(49)
    const multiple = await window.batchTest.loadImageBatch(50)
    const otherOwner = await window.batchTest.loadImageBatch(51)
    return {
      image: image.lineage,
      batch: batch.lineage,
      referenceType: batch.reference.type,
      referenceContents: await Promise.all(
        multiple.reference.map((file) => file.text())
      ),
      multipleLineage: multiple.lineage,
      otherOwner,
    }
  })
  assert.deepEqual(editingAfterReload.image, editingAfterReload.batch)
  assert.equal(editingAfterReload.image.parentId, 'selected-version')
  assert.deepEqual(
    editingAfterReload.image.context.map((turn) => turn.prompt),
    ['Keep the red logo', 'Blue sky']
  )
  assert.equal(editingAfterReload.referenceType, 'image/png')
  assert.deepEqual(editingAfterReload.referenceContents, [
    'first-reference',
    'second-reference',
  ])
  assert.deepEqual(editingAfterReload.multipleLineage, editingAfterReload.batch)
  assert.equal(editingAfterReload.otherOwner, null)
  assert.deepEqual(errors, [])
  console.log(
    'PASS: history survives 20+ images, 100+ MiB, reload, concurrent deduplication, owner isolation and a failed new write; edit ancestry and pending reference survive reload; model requests=0'
  )
} finally {
  await browser?.close()
  await rm(temporaryDirectory, { recursive: true, force: true })
}
