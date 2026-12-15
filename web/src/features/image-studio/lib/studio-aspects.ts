import type { SelectableImageAspect } from '../types'

export const studioAspects = [
  { value: 'square', label: 'Square image', ratio: '1:1', shape: 'size-7' },
  { value: 'landscape', label: 'Landscape', ratio: '3:2', shape: 'h-5 w-8' },
  { value: 'portrait', label: 'Portrait', ratio: '2:3', shape: 'h-7 w-5' },
  {
    value: 'landscape_4_3',
    label: 'Landscape',
    ratio: '4:3',
    shape: 'h-6 w-8',
  },
  { value: 'portrait_3_4', label: 'Portrait', ratio: '3:4', shape: 'h-8 w-6' },
  {
    value: 'landscape_16_9',
    label: 'Landscape',
    ratio: '16:9',
    shape: 'h-[18px] w-8',
  },
  {
    value: 'portrait_9_16',
    label: 'Portrait',
    ratio: '9:16',
    shape: 'h-8 w-[18px]',
  },
] as const satisfies ReadonlyArray<{
  value: SelectableImageAspect
  label: string
  ratio: string
  shape: string
}>
