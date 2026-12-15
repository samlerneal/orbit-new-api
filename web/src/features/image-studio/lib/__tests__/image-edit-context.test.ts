import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ImageAspect } from '../../types'
import {
  createImageLineage,
  imageEditSource,
  imageSeriesCovers,
} from '../image-edit-context'

test('editing an older image inherits only its ancestry, not a newer sibling', () => {
  const root = {
    id: 'a',
    ownerId: 1,
    prompt: 'keep the logo',
    aspect: 'square' as const,
  }
  const b = {
    ...root,
    id: 'b',
    prompt: 'night',
    lineage: createImageLineage(
      'night',
      'square',
      'unused',
      imageEditSource(root, 1)
    ),
  }
  const c = createImageLineage(
    'watercolor',
    'square',
    'unused',
    imageEditSource(root, 1)
  )
  const d = createImageLineage(
    'snow',
    'portrait',
    'unused',
    imageEditSource(b, 1)
  )
  assert.deepEqual(
    c.context.map((turn) => turn.prompt),
    ['keep the logo', 'watercolor']
  )
  assert.deepEqual(
    d.context.map((turn) => turn.prompt),
    ['keep the logo', 'night', 'snow']
  )
  assert.equal(c.seriesId, d.seriesId)
  assert.equal(c.parentId, 'a')
  assert.equal(d.parentId, 'b')
})

test('unrelated uploads begin fresh context and another account cannot inherit a source', () => {
  assert.deepEqual(
    createImageLineage('edit upload', 'square', 'fresh').context,
    [{ prompt: 'edit upload', aspect: 'square' }]
  )
  assert.throws(() =>
    imageEditSource(
      { id: 'a', ownerId: 2, prompt: 'private', aspect: 'square' },
      1
    )
  )
})

test('a retired aspect can remain in ancestry without becoming the new requested aspect', () => {
  const source = imageEditSource(
    {
      id: 'old-portrait',
      ownerId: 1,
      prompt: 'old portrait',
      aspect: 'xiaohongshu',
    },
    1
  )
  const next = createImageLineage(
    'new background',
    'portrait',
    'unused',
    source
  )
  assert.deepEqual(
    next.context.map((turn) => turn.aspect),
    ['xiaohongshu', 'portrait']
  )
})

test('context overflow is rejected before submission, never silently truncated', () => {
  const source = {
    seriesId: 'a',
    parentId: 'a',
    context: Array.from({ length: 8 }, () => ({
      prompt: '字'.repeat(4000),
      aspect: 'square' as const,
    })),
  }
  assert.throws(() =>
    createImageLineage('字'.repeat(1000), 'square', 'unused', source)
  )
  assert.equal(source.context.length, 8)
})

test('new canvas ratios survive continuous edit ancestry without changing earlier turns', () => {
  const aspects = [
    'square',
    'landscape',
    'portrait',
    'landscape_4_3',
    'portrait_3_4',
    'landscape_16_9',
    'portrait_9_16',
  ] as ImageAspect[]
  let image = {
    id: 'root',
    ownerId: 1,
    prompt: 'Original composition',
    aspect: aspects[0],
    lineage: createImageLineage('Original composition', aspects[0], 'series'),
  }
  for (const aspect of aspects.slice(1)) {
    image = {
      ...image,
      id: aspect,
      aspect,
      prompt: `Compose ${aspect}`,
      lineage: createImageLineage(
        `Compose ${aspect}`,
        aspect,
        'unused',
        imageEditSource(image, 1)
      ),
    }
  }
  assert.deepEqual(
    imageEditSource(image, 1).context.map((turn) => turn.aspect),
    aspects
  )
})

test('history covers group an entire editing tree but keep unrelated creations separate', () => {
  const root = {
    id: 'a',
    ownerId: 1,
    prompt: 'root',
    aspect: 'square' as const,
  }
  const source = imageEditSource(root, 1)
  const b = {
    ...root,
    id: 'b',
    lineage: createImageLineage('night', 'square', 'unused', source),
  }
  const c = {
    ...root,
    id: 'c',
    lineage: createImageLineage('day', 'square', 'unused', source),
  }
  const other = { ...root, id: 'other' }
  assert.deepEqual(
    imageSeriesCovers([c, other, b, root]).map((image) => image.id),
    ['c', 'other']
  )
  assert.deepEqual(
    imageEditSource(c, 1).context.map((turn) => turn.prompt),
    ['root', 'day']
  )
  // Removing the ancestor image does not erase the child's context snapshot.
  assert.deepEqual(
    imageSeriesCovers([c, b]).map((image) => image.id),
    ['c']
  )
})
