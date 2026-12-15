export const LEGACY_IMAGE_MODEL = 'gpt-image-2'
export const DEFAULT_IMAGE_MODEL = 'gpt-image-2.6-sunburst'

export const studioImageModels = [
  {
    id: DEFAULT_IMAGE_MODEL,
    label: 'GPT Image 2.6 Sunburst',
    mode: 'precision',
  },
  { id: 'gpt-image-2.6-flare', label: 'GPT Image 2.6 Flare', mode: 'fast' },
  {
    id: 'gpt-image-2.5-sunburst',
    label: 'GPT Image 2.5 Sunburst',
    mode: 'precision',
  },
  { id: 'gpt-image-2.5-flare', label: 'GPT Image 2.5 Flare', mode: 'fast' },
  { id: LEGACY_IMAGE_MODEL, label: 'GPT Image 2', mode: null },
] as const

export type StudioImageModel = (typeof studioImageModels)[number]['id']

export function isStudioImageModel(value: unknown): value is StudioImageModel {
  return studioImageModels.some((entry) => entry.id === value)
}
