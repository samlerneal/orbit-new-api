/* Copyright (C) 2023-2026 QuantumNous */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  PUBLIC_COMPARISON_CATALOG,
  type PublicComparisonGroup,
} from '../public-comparison-catalog'
import type { PricingModel } from '../types'
import {
  canShowGroupComparison,
  convertUsdToCny,
  getPublicComparisonResults,
} from './public-comparison'

function model(
  model_name: string,
  model_ratio: number,
  completion_ratio: number,
  cache_ratio: number | null,
  create_cache_ratio: number | null
): PricingModel {
  return {
    id: 1,
    model_name,
    quota_type: 0,
    model_ratio,
    completion_ratio,
    cache_ratio,
    create_cache_ratio,
    enable_groups: ['default'],
  }
}

const validModels = [
  model('gpt-6.3-astra', 0.24, 5, 0.05, 1.25),
  model('gpt-6.2-astra', 0.24, 5, 0.05, 1.25),
  model('gpt-6.2-sol', 0.06, 5, 0.05, 1.25),
  model('gpt-6.1-sol', 0.06, 5, 0.05, 1.25),
  model('gpt-6.1-terra', 0.03, 5, 0.05, 1.25),
  model('gpt-6-astra', 0.3, 5, 0.1, 1.25),
  model('gpt-6-sol', 0.06, 5, 0.1, 1.25),
  model('gpt-6-luna', 0.003, 5, 0.1, 1.25),
]

describe('public comparison', () => {
  test('shows all eight approved models at 6% and 94% savings', () => {
    const results = getPublicComparisonResults(
      validModels,
      PUBLIC_COMPARISON_CATALOG
    )
    assert.equal(results.length, 8)
    assert.equal(
      canShowGroupComparison(results, PUBLIC_COMPARISON_CATALOG[0]),
      true
    )
    assert.ok(results.every((result) => result.savingsPercent === 94))
  })

  test('lists only the approved standard models with exact per-model prices', () => {
    const results = getPublicComparisonResults(
      validModels,
      PUBLIC_COMPARISON_CATALOG
    )
    assert.deepEqual(
      results.map((result) => result.model.model_name),
      [
        'gpt-6.3-astra',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-6.1-sol',
        'gpt-6.1-terra',
        'gpt-6-astra',
        'gpt-6-sol',
        'gpt-6-luna',
      ]
    )
    assert.deepEqual(
      results.map((result) =>
        Object.fromEntries(
          Object.entries(result.salePrices).map(([dimension, amount]) => [
            dimension,
            amount === null ? null : Number(amount.toFixed(8)),
          ])
        )
      ),
      [
        { input: 0.48, output: 2.4, cacheCreate: 0.6, cacheRead: 0.024 },
        { input: 0.48, output: 2.4, cacheCreate: 0.6, cacheRead: 0.024 },
        { input: 0.12, output: 0.6, cacheCreate: 0.15, cacheRead: 0.006 },
        { input: 0.12, output: 0.6, cacheCreate: 0.15, cacheRead: 0.006 },
        { input: 0.06, output: 0.3, cacheCreate: 0.075, cacheRead: 0.003 },
        { input: 0.6, output: 3, cacheCreate: 0.75, cacheRead: 0.06 },
        { input: 0.12, output: 0.6, cacheCreate: 0.15, cacheRead: 0.012 },
        { input: 0.006, output: 0.03, cacheCreate: 0.0075, cacheRead: 0.0006 },
      ]
    )
  })

  test('does not promote retired or nonstandard models from stale API data', () => {
    const excluded = [
      'gpt-5.4-mini',
      'gpt-5.5',
      'gpt-5.5-pro',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-6-chat-thinking',
      'codex-auto-review',
    ]
    const results = getPublicComparisonResults(
      [
        ...validModels,
        ...excluded.map((name) => model(name, 0.15, 6, 0.1, 1.25)),
      ],
      PUBLIC_COMPARISON_CATALOG
    )
    assert.equal(results.length, 8)
    assert.ok(
      results.every((result) => !excluded.includes(result.model.model_name))
    )
  })

  test('converts site and official prices with the same exchange rate', () => {
    const result = getPublicComparisonResults(
      validModels,
      PUBLIC_COMPARISON_CATALOG
    ).find(({ model }) => model.model_name === 'gpt-6.2-sol')

    assert.ok(result)
    const dimensions = ['input', 'output', 'cacheCreate', 'cacheRead'] as const
    assert.deepEqual(
      dimensions.map((dimension) =>
        Number(convertUsdToCny(result.salePrices[dimension], 7.2)?.toFixed(6))
      ),
      [0.864, 4.32, 1.08, 0.0432]
    )
    assert.deepEqual(
      dimensions.map((dimension) =>
        Number(
          convertUsdToCny(result.officialPrices[dimension], 7.2)?.toFixed(6)
        )
      ),
      [14.4, 72, 18, 0.72]
    )
  })

  test('fails closed for unavailable prices and invalid exchange rates', () => {
    assert.equal(convertUsdToCny(null, 7.2), null)
    assert.equal(convertUsdToCny(1, 0), null)
    assert.equal(convertUsdToCny(1, Number.NaN), null)
    assert.equal(convertUsdToCny(Number.POSITIVE_INFINITY, 7.2), null)
  })

  test('prices Astra 6.3 at the existing discount and production CNY rate', () => {
    const result = getPublicComparisonResults(
      validModels,
      PUBLIC_COMPARISON_CATALOG
    ).find(({ model }) => model.model_name === 'gpt-6.3-astra')
    assert.ok(result)
    assert.deepEqual(
      (['input', 'output', 'cacheCreate', 'cacheRead'] as const).map(
        (dimension) =>
          Number(convertUsdToCny(result.salePrices[dimension], 7)?.toFixed(6))
      ),
      [3.36, 16.8, 4.2, 0.168]
    )
    assert.equal(result.savingsPercent, 94)
  })

  test('fails closed when conversion overflows or underflows', () => {
    assert.equal(convertUsdToCny(Number.MAX_VALUE, 2), null)
    assert.equal(convertUsdToCny(Number.MIN_VALUE, Number.MIN_VALUE), null)
  })

  test('suppresses a group when a required cache ratio is missing or invalid', () => {
    const results = getPublicComparisonResults(
      validModels.map((item) =>
        item.model_name === 'gpt-6.1-terra'
          ? { ...item, cache_ratio: null }
          : item
      ),
      PUBLIC_COMPARISON_CATALOG
    )
    assert.equal(
      canShowGroupComparison(results, PUBLIC_COMPARISON_CATALOG[0]),
      false
    )
  })

  test('rejects non-token, dynamic, and wrong-group models', () => {
    for (const invalid of [
      { ...validModels[0], quota_type: 1 },
      { ...validModels[0], billing_expr: 'input*2' },
      { ...validModels[0], enable_groups: ['other'] },
    ]) {
      assert.equal(
        getPublicComparisonResults([invalid], PUBLIC_COMPARISON_CATALOG).length,
        0
      )
    }
  })

  test('does not calculate catalog dimensions marked not_applicable', () => {
    const guardedModel = model('gpt-6.3-astra', 0.24, 5, 0.05, null)
    Object.defineProperty(guardedModel, 'create_cache_ratio', {
      get: () => {
        throw new Error('not_applicable cache creation was calculated')
      },
    })
    const catalogModel = PUBLIC_COMPARISON_CATALOG[0].models[0]
    const group: PublicComparisonGroup = {
      ...PUBLIC_COMPARISON_CATALOG[0],
      models: [
        {
          ...catalogModel,
          officialPrices: {
            ...catalogModel.officialPrices,
            cacheCreate: 'not_applicable',
          },
        },
      ],
    }
    const results = getPublicComparisonResults([guardedModel], [group])
    assert.equal(results.length, 1)
    assert.equal(results[0].salePrices.cacheCreate, null)
    assert.equal(results[0].officialPrices.cacheCreate, null)
  })
})
