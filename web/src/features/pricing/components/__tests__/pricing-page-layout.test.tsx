/* Copyright (C) 2023-2026 QuantumNous */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import i18n from '@/i18n/config'

import { PUBLIC_COMPARISON_CATALOG } from '../../public-comparison-catalog'
import type { PricingModel, PricingVendor } from '../../types'

const VIEWPORT_WIDTHS = [1440, 1024, 390]
const OWNER_GROUP_DESCRIPTION =
  'Self-hosted account pool for everyday Codex / API coding requests; cache writes follow the model price table.'

let container: HTMLDivElement
let root: Root
let PricingCatalogLayout: typeof import('../../index').PricingCatalogLayout

const imageModel: PricingModel = {
  id: 99,
  model_name: 'gpt-image-2',
  vendor_id: 4,
  quota_type: 1,
  model_price: 0.03 / 7,
  model_ratio: 0,
  completion_ratio: 0,
  enable_groups: ['default'],
  group_ratio: { default: 1 },
}

function validComparisonModels(): PricingModel[] {
  const ratios = [
    [0.24, 5, 0.05, 1.25],
    [0.24, 5, 0.05, 1.25],
    [0.06, 5, 0.05, 1.25],
    [0.06, 5, 0.05, 1.25],
    [0.03, 5, 0.05, 1.25],
    [0.3, 5, 0.1, 1.25],
    [0.06, 5, 0.1, 1.25],
    [0.003, 5, 0.1, 1.25],
  ] as const

  return PUBLIC_COMPARISON_CATALOG[0].models.map((catalogModel, index) => ({
    id: index + 1,
    model_name: catalogModel.publicModelId,
    vendor_id: 4,
    vendor_name: 'OpenAI',
    quota_type: 0,
    model_ratio: ratios[index][0],
    completion_ratio: ratios[index][1],
    cache_ratio: ratios[index][2],
    create_cache_ratio: ratios[index][3],
    enable_groups: ['default'],
  }))
}

async function renderLayout(options?: {
  models?: PricingModel[]
  vendors?: PricingVendor[]
  usdExchangeRate?: number
  onModelClick?: (modelName: string) => void
}) {
  await act(async () => {
    root.render(
      createElement(PricingCatalogLayout, {
        models: options?.models ?? validComparisonModels(),
        vendors: options?.vendors ?? [
          { id: 4, name: 'OpenAI' },
          { id: 5, name: 'Anthropic' },
        ],
        usdExchangeRate: options?.usdExchangeRate ?? 7.2,
        onModelClick: options?.onModelClick ?? (() => undefined),
      })
    )
  })
}

function assertSixColumnTable(width: number) {
  const tables = container.querySelectorAll('table')
  assert.equal(tables.length, 1, `table count at ${width}px`)
  assert.deepEqual(
    [...tables[0].querySelectorAll('th')].map((header) =>
      header.textContent?.trim()
    ),
    [
      'Model',
      'Input price',
      'Output price',
      'Cache write',
      'Cache read',
      'Savings',
    ]
  )
  const rows = tables[0].querySelectorAll('tbody tr')
  assert.equal(rows.length, 8)
  assert.deepEqual(
    [...rows].map((row) => row.getAttribute('data-model-name')),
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
  assert.equal(
    new Set([...rows].map((row) => row.getAttribute('data-model-name'))).size,
    8
  )
}

before(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/pricing' })
  ;(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
  await i18n.changeLanguage('en')
  PricingCatalogLayout = (await import('../../index')).PricingCatalogLayout
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.replaceChildren(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  container?.remove()
})

after(() => {
  GlobalRegistrator.unregister()
})

describe('public pricing page layout', () => {
  test('shows one model and one per-image CNY price without aspect columns or channel descriptions', async () => {
    await renderLayout({
      models: [...validComparisonModels(), imageModel],
      usdExchangeRate: 7,
    })
    assert.equal(container.querySelectorAll('table').length, 2)
    assert.equal(container.querySelectorAll('[data-model-name]').length, 9)
    const imageGroup = container.querySelector(
      '[data-pricing-group="gpt-image"]'
    )
    assert.ok(imageGroup)
    assert.deepEqual(
      [...imageGroup.querySelectorAll('[data-site-price-value]')].map(
        (node) => node.textContent
      ),
      ['¥0.03']
    )
    assert.deepEqual(
      [...imageGroup.querySelectorAll('th')].map((node) => node.textContent),
      ['Model', 'Price']
    )
    assert.equal(imageGroup.querySelectorAll('tbody td').length, 2)
    assert.doesNotMatch(
      imageGroup.textContent ?? '',
      /1024|1536|Square|Landscape|Portrait|Pro accounts|Site price|Official/
    )
    assert.match(imageGroup.textContent ?? '', /per image/)
    assert.equal(imageGroup.querySelector('[data-official-price]'), null)
    assert.equal(imageGroup.querySelector('[data-pricing-savings-badge]'), null)
    assert.doesNotMatch(
      container.querySelector('[data-pricing-block="product-group-navigation"]')
        ?.textContent ?? '',
      /Image generation/
    )
  })

  test('keeps image-only catalogs visible and uses current group and currency rates', async () => {
    await renderLayout({ models: [imageModel], usdExchangeRate: 7 })
    assert.doesNotMatch(container.textContent ?? '', /No models found/)
    assert.match(container.textContent ?? '', /OpenAI/)
    assert.equal(
      container.querySelector(
        '[data-pricing-block="product-group-navigation"]'
      ),
      null
    )
    await renderLayout({
      models: [
        { ...imageModel, model_price: 0.02, group_ratio: { default: 0.5 } },
      ],
      usdExchangeRate: 7.2,
    })
    assert.deepEqual(
      [...container.querySelectorAll('[data-site-price-value]')].map(
        (node) => node.textContent
      ),
      ['¥0.072']
    )
  })

  test('does not advertise unconfigured, token-priced, or unavailable image pricing', async () => {
    for (const invalid of [
      { ...imageModel, model_price: undefined },
      { ...imageModel, model_price: -1 },
      { ...imageModel, model_price: Number.NaN },
      { ...imageModel, group_ratio: undefined },
      { ...imageModel, group_ratio: { default: 0 } },
      { ...imageModel, enable_groups: ['private'] },
      { ...imageModel, quota_type: 0 },
      { ...imageModel, billing_expr: '1' },
    ]) {
      await renderLayout({ models: [invalid], usdExchangeRate: 7 })
      assert.equal(
        container.querySelector('[data-pricing-group="gpt-image"]'),
        null
      )
    }
  })

  test('shows only configured studio models in catalog order at their own prices', async () => {
    const names = [
      'gpt-image-2.6-sunburst',
      'gpt-image-2.6-flare',
      'gpt-image-2.5-sunburst',
      'gpt-image-2.5-flare',
      'gpt-image-2',
    ]
    const models = names.map((name, i) => ({
      ...imageModel,
      id: 110 + i,
      model_name: name,
      model_price: (3 + i) / 700,
    }))
    await renderLayout({
      models: [
        ...[...models].reverse(),
        { ...imageModel, model_name: 'gpt-image-2.6-other' },
      ],
      usdExchangeRate: 7,
    })
    const rows = [
      ...container.querySelectorAll(
        '[data-pricing-group="gpt-image"] [data-model-name]'
      ),
    ]
    assert.deepEqual(
      rows.map((row) => row.getAttribute('data-model-name')),
      names
    )
    assert.deepEqual(
      rows.map(
        (row) => row.querySelector('[data-site-price-value]')?.textContent
      ),
      ['¥0.03', '¥0.04', '¥0.05', '¥0.06', '¥0.07']
    )
  })

  test('opens image model details with pointer and keyboard activation', async () => {
    const selected: string[] = []
    await renderLayout({
      models: [imageModel],
      usdExchangeRate: 7,
      onModelClick: (name) => selected.push(name),
    })
    const row = container.querySelector<HTMLElement>(
      '[data-model-name="gpt-image-2"]'
    )
    assert.ok(row)
    await act(async () => row.click())
    await act(async () =>
      row.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
      )
    )
    assert.deepEqual(selected, ['gpt-image-2', 'gpt-image-2'])
  })

  test('uses one accessible six-column table at every locked viewport', async () => {
    for (const width of VIEWPORT_WIDTHS) {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        value: width,
      })
      await renderLayout()
      assertSixColumnTable(width)

      const page = container.querySelector('[data-pricing-page]')
      const scrollRegion = container.querySelector(
        '[data-pricing-table-scroll]'
      )
      assert.ok(page)
      assert.match(page.className, /min-w-0/)
      assert.match(page.className, /max-w-full/)
      assert.ok(scrollRegion)
      assert.equal(scrollRegion.getAttribute('role'), 'region')
      assert.equal(scrollRegion.getAttribute('tabindex'), '0')
      assert.match(scrollRegion.className, /overflow-x-auto/)
      assert.equal(
        container.querySelector('[data-horizontal-scroll-hint]'),
        null
      )
    }
  })

  test('renders the locked text hierarchy and only non-empty taxonomy', async () => {
    await renderLayout()

    assert.deepEqual(
      [...container.querySelectorAll('[data-pricing-block]')].map((block) =>
        block.getAttribute('data-pricing-block')
      ),
      [
        'title',
        'supplier-navigation',
        'product-group-navigation',
        'catalog-table',
      ]
    )
    assert.match(container.textContent ?? '', /Model pricing/)
    assert.match(
      container.textContent ?? '',
      /Text models billed by multiplier · Image models billed per image/
    )
    assert.match(container.textContent ?? '', /OpenAI/)
    assert.doesNotMatch(container.textContent ?? '', /Anthropic/)
    assert.equal(
      container.querySelector('[data-pricing-group-heading]')?.textContent,
      'Text chat'
    )
    assert.equal(
      container.querySelector('[data-pricing-block="product-group-navigation"]')
        ?.textContent,
      'GPT-Pro'
    )
    assert.equal(
      container.querySelector('[data-pricing-group-description]')?.textContent,
      OWNER_GROUP_DESCRIPTION
    )
    assert.match(container.textContent ?? '', /6% of official price/)
    assert.match(
      container.querySelector('[data-pricing-block="title"]')?.className ?? '',
      /text-center/
    )
    assert.match(
      container.querySelector('[data-pricing-billing-notes]')?.className ?? '',
      /text-center/
    )
    assert.match(
      container.textContent ?? '',
      /All prices are in CNY; text models are billed per 1M tokens/
    )
    assert.match(
      container.textContent ?? '',
      /Text model charges use console real-time group multipliers/
    )
  })

  test('uses one exchange rate for every site and official CNY price', async () => {
    await renderLayout({ usdExchangeRate: 7.2 })

    const solRow = container.querySelector('[data-model-name="gpt-6.2-sol"]')
    assert.ok(solRow)
    assert.deepEqual(
      [...solRow.querySelectorAll('[data-site-price]')].map((price) =>
        price.textContent?.trim()
      ),
      [
        'Site price¥0.864',
        'Site price¥4.32',
        'Site price¥1.08',
        'Site price¥0.0432',
      ]
    )
    assert.deepEqual(
      [...solRow.querySelectorAll('[data-official-price]')].map((price) =>
        price.textContent?.trim()
      ),
      [
        'Official price¥14.40',
        'Official price¥72.00',
        'Official price¥18.00',
        'Official price¥0.72',
      ]
    )
    assert.doesNotMatch(container.textContent ?? '', /NaN|\$|free/i)
  })

  test('hides retired 5.6 models from stale API data without blanking the remaining catalog', async () => {
    await renderLayout({
      models: [
        ...validComparisonModels(),
        ...['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'].map(
          (model_name, index) => ({
            id: 100 + index,
            model_name,
            vendor_id: 4,
            vendor_name: 'OpenAI',
            quota_type: 0,
            model_ratio: 0.15,
            completion_ratio: 6,
            cache_ratio: 0.1,
            create_cache_ratio: 1.25,
            enable_groups: ['default'],
          })
        ),
      ],
    })

    assertSixColumnTable(1024)
    assert.doesNotMatch(container.textContent ?? '', /gpt-5\.6|No models found/)
    assert.match(container.textContent ?? '', /6% of official price/)
  })

  test('removes search, controls, counts, sources, dates, hints, and cards', async () => {
    await renderLayout()

    assert.equal(container.querySelectorAll('input').length, 0)
    assert.equal(
      container.querySelector('[data-pricing-secondary-controls]'),
      null
    )
    assert.equal(container.querySelectorAll('aside').length, 0)
    assert.doesNotMatch(
      container.textContent ?? '',
      /models enabled|Price source|Verified on|More|Card view|Table view/
    )

    const source = readFileSync(
      resolve('src/features/pricing/index.tsx'),
      'utf8'
    )
    assert.doesNotMatch(source, /SearchBar|PricingToolbar|useFilters/)
    assert.doesNotMatch(source, /ModelCardGrid|viewMode|filteredModels/)
  })

  test('keeps all new page labels translated in all supported locales', () => {
    const localeDirectory = resolve('src/i18n/locales')
    for (const filename of [
      'zh.json',
      'zh-TW.json',
      'en.json',
      'ru.json',
      'fr.json',
      'ja.json',
      'vi.json',
    ]) {
      const locale = JSON.parse(
        readFileSync(resolve(localeDirectory, filename), 'utf8')
      ) as { translation: Record<string, string> }
      for (const key of [
        'Image generation',
        'per image',
        'Per image',
        'Text chat',
        OWNER_GROUP_DESCRIPTION,
        'Model pricing',
        'Text models billed by multiplier · Image models billed per image',
        'Site price',
        'Official price',
        'Save {{percent}}%',
        'All prices are in CNY; text models are billed per 1M tokens, and image models per generated image.',
        'Text model charges use console real-time group multipliers; image model charges use fixed unit prices in this table.',
      ]) {
        assert.ok(locale.translation[key], `${filename}: missing ${key}`)
      }
    }
  })

  test('renders the approved simplified copy when switching to Chinese', async () => {
    try {
      await i18n.changeLanguage('zhCN')
      await renderLayout({
        models: [...validComparisonModels(), imageModel],
        usdExchangeRate: 7,
      })
      assert.equal(
        container.querySelector('[data-pricing-group-heading]')?.textContent,
        '文本对话'
      )
      assert.equal(
        container.querySelector('[data-pricing-group-description]')
          ?.textContent,
        '自营号池，适合日常 Codex / API 编程请求；缓存写入按模型价格表展示'
      )
      const imageGroup = container.querySelector(
        '[data-pricing-group="gpt-image"]'
      )
      assert.ok(imageGroup)
      assert.deepEqual(
        [...imageGroup.querySelectorAll('th')].map((node) => node.textContent),
        ['模型', '价格']
      )
      assert.doesNotMatch(
        imageGroup.textContent ?? '',
        /专属|方图|横图|竖图|官方|本站价/
      )
    } finally {
      await act(async () => i18n.changeLanguage('en'))
    }
  })

  test('reuses the shared footer after the pricing content without copying its implementation', () => {
    const source = readFileSync(
      resolve('src/features/pricing/index.tsx'),
      'utf8'
    )
    assert.match(
      source,
      /import \{ Footer \} from '@\/components\/layout\/components\/footer'/
    )
    assert.match(source, /<\/PageTransition>\s*<Footer \/>/)
  })
})
