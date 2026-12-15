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
    await history.saveImageHistoryItem({
      ...item(60, 52),
      deliveryPending: true,
    })
    const hiddenDelivery = await history.loadImageHistory(52)
    const stagedDelivery = await history.loadImageHistory(52, true)
    await history.settleImageHistoryDelivery(52, '60', false)
    const cancelledDelivery = await history.loadImageHistory(52, true)
    await history.saveImageHistoryItem({
      ...item(61, 52),
      deliveryPending: true,
    })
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
    await window.batchTest.saveImageBatch(
      {
        ...editingBatch,
        ownerId: 53,
        model: 'gpt-image-2',
        draftChanged: true,
        draft: {
          model: 'gpt-image-2',
          prompt: 'Continue with green sky',
          aspect: 'portrait',
          total: 5,
          reference: [
            new File([blob], 'base.png', { type: 'image/png' }),
            new File([blob], 'style.png', { type: 'image/png' }),
          ],
          source: {
            seriesId: lineage.seriesId,
            parentId: 'selected-version',
            context: lineage.context.slice(0, -1),
          },
        },
      },
      53
    )
    window.batchTest.markImageBatchPaused(53, 'paused')
    const canvasPresets = [
      ['square', 1024, 1024],
      ['landscape', 1536, 1024],
      ['portrait', 1024, 1536],
      ['landscape_4_3', 1024, 768],
      ['portrait_3_4', 768, 1024],
      ['landscape_16_9', 1280, 720],
      ['portrait_9_16', 720, 1280],
      ['xiaohongshu', 1056, 1408],
    ]
    for (const [index, [aspect, width, height]] of canvasPresets.entries()) {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const pixels = await new Promise((resolve) =>
        canvas.toBlob(resolve, 'image/png')
      )
      const image = {
        ...item(100 + index, 70, pixels),
        aspect,
        width,
        height,
        size: `${width}×${height} PNG`,
        lineage: {
          seriesId: 'new-canvases',
          context: [{ prompt: 'Local history regression fixture', aspect }],
        },
      }
      await history.saveImageHistoryItem(image)
      await window.batchTest.saveImageBatch(
        {
          version: 1,
          protocol: 2,
          ownerId: 70 + index,
          model: 'gpt-image-2',
          device: crypto.randomUUID(),
          prompt: image.prompt,
          aspect,
          total: 2,
          completedIds: [],
          fundingRevision: '0',
          lineage: image.lineage,
          draftChanged: true,
          draft: {
            model: 'gpt-image-2',
            prompt: 'Restore this canvas',
            aspect,
            total: 1,
            reference: new File([pixels], 'base.png', { type: 'image/png' }),
            source: { ...image.lineage, parentId: image.id },
          },
        },
        70 + index
      )
      window.batchTest.markImageBatchPaused(
        70 + index,
        index % 2 ? 'interrupted' : 'paused'
      )
    }
    const textOnlyBatch = {
      ...editingBatch,
      ownerId: 54,
      lineage: undefined,
      reference: [],
      draftChanged: true,
      draft: {
        model: 'gpt-image-2',
        prompt: 'Revised text-only prompt',
        aspect: 'portrait',
        total: 1,
        reference: [],
      },
    }
    await window.batchTest.saveImageBatch(textOnlyBatch, 54)
    // Existing draft rows may already contain the old empty-array form. Test
    // the actual decoder as well as the normalized write path.
    await new Promise((resolve, reject) => {
      const open = indexedDB.open('orbit-image-batches-v1', 2)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const transaction = open.result.transaction('batches', 'readwrite')
        transaction
          .objectStore('batches')
          .put({ ...textOnlyBatch, ownerId: 55 })
        transaction.oncomplete = () => {
          open.result.close()
          resolve()
        }
        transaction.onerror = () => {
          open.result.close()
          reject(transaction.error)
        }
      }
    })
    return {
      hiddenDeliveryCount: hiddenDelivery.length,
      stagedDeliveryCount: stagedDelivery.length,
      cancelledDeliveryCount: cancelledDelivery.length,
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
  assert.equal(results.hiddenDeliveryCount, 0)
  assert.equal(results.stagedDeliveryCount, 1)
  assert.equal(results.cancelledDeliveryCount, 0)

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
    const editedDraft = await window.batchTest.loadImageBatch(53)
    const canvasImages = await window.historyTest.loadImageHistory(70)
    const canvasBatches = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        window.batchTest.loadImageBatch(70 + index)
      )
    )
    const textOnly = await window.batchTest.loadImageBatch(54)
    const oldEmptyArray = await window.batchTest.loadImageBatch(55)
    const pendingBefore = await window.historyTest.loadImageHistory(52)
    await window.historyTest.settleImageHistoryDelivery(52, '61', true)
    const promoted = await window.historyTest.loadImageHistory(52)
    return {
      pendingBefore: pendingBefore.length,
      promoted: promoted.map((item) => ({
        id: item.generationId,
        pending: item.deliveryPending,
        bytes: item.blob.size,
      })),
      draft: {
        ...editedDraft.draft,
        reference: editedDraft.draft.reference.map((file) => ({
          name: file.name,
          size: file.size,
        })),
      },
      pauseReason: editedDraft.pauseReason,
      canvasImages: canvasImages.map((entry) => ({
        aspect: entry.aspect,
        width: entry.width,
        height: entry.height,
      })),
      canvasDrafts: canvasBatches.map((entry) => ({
        aspect: entry.aspect,
        draft: entry.draft.aspect,
        ancestor: entry.draft.source.context[0].aspect,
        reference: entry.draft.reference.name,
        pause: entry.pauseReason,
      })),
      emptyReferences: [textOnly, oldEmptyArray].map((entry) => ({
        reference: entry.reference,
        draftReference: entry.draft.reference,
        prompt: entry.draft.prompt,
        aspect: entry.draft.aspect,
      })),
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
  assert.equal(editingAfterReload.pendingBefore, 0)
  assert.equal(editingAfterReload.promoted.length, 1)
  assert.equal(editingAfterReload.promoted[0].id, '61')
  assert.equal(editingAfterReload.promoted[0].pending, undefined)
  assert.ok(editingAfterReload.promoted[0].bytes > 0)
  assert.equal(editingAfterReload.pauseReason, 'paused')
  const expectedCanvases = [
    { aspect: 'square', width: 1024, height: 1024 },
    { aspect: 'landscape', width: 1536, height: 1024 },
    { aspect: 'portrait', width: 1024, height: 1536 },
    { aspect: 'landscape_4_3', width: 1024, height: 768 },
    { aspect: 'portrait_3_4', width: 768, height: 1024 },
    { aspect: 'landscape_16_9', width: 1280, height: 720 },
    { aspect: 'portrait_9_16', width: 720, height: 1280 },
    { aspect: 'xiaohongshu', width: 1056, height: 1408 },
  ]
  assert.deepEqual(
    editingAfterReload.canvasImages,
    expectedCanvases.toReversed()
  )
  assert.deepEqual(
    editingAfterReload.canvasDrafts,
    expectedCanvases.map(({ aspect }, index) => ({
      aspect,
      draft: aspect,
      ancestor: aspect,
      reference: 'base.png',
      pause: index % 2 ? 'interrupted' : 'paused',
    }))
  )
  assert.deepEqual(editingAfterReload.emptyReferences, [
    {
      reference: undefined,
      draftReference: undefined,
      prompt: 'Revised text-only prompt',
      aspect: 'portrait',
    },
    {
      reference: undefined,
      draftReference: undefined,
      prompt: 'Revised text-only prompt',
      aspect: 'portrait',
    },
  ])
  assert.equal(editingAfterReload.draft.model, 'gpt-image-2')
  assert.equal(editingAfterReload.draft.prompt, 'Continue with green sky')
  assert.equal(editingAfterReload.draft.aspect, 'portrait')
  assert.equal(editingAfterReload.draft.total, 5)
  assert.equal(editingAfterReload.draft.source.parentId, 'selected-version')
  assert.deepEqual(
    editingAfterReload.draft.reference.map((file) => file.name),
    ['base.png', 'style.png']
  )
  assert.deepEqual(errors, [])
  console.log(
    'PASS: history survives 20+ images, 100+ MiB, reload, concurrent deduplication, owner isolation and a failed new write; edit ancestry and pending reference survive reload; model requests=0'
  )
} finally {
  await browser?.close()
  await rm(temporaryDirectory, { recursive: true, force: true })
}
