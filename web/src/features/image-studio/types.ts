import type { StudioImageModel } from '@/lib/image-studio-models'

import type {
  ImageDiagnostic,
  ImageDiagnosticContext,
} from './lib/image-diagnostics'
import type { ImageEditSource, ImageLineage } from './lib/image-edit-context'
import type { ImageReferences } from './lib/image-references'

export type ImageAspect =
  | 'square'
  | 'xiaohongshu'
  | 'landscape'
  | 'portrait'
  | 'landscape_4_3'
  | 'portrait_3_4'
  | 'landscape_16_9'
  | 'portrait_9_16'

export const imageAspectMetadata: Record<
  ImageAspect,
  { aspect: ImageAspect; height: number; size: string; width: number }
> = {
  square: {
    aspect: 'square',
    height: 1024,
    size: '1024×1024 PNG',
    width: 1024,
  },
  xiaohongshu: {
    aspect: 'xiaohongshu',
    height: 1408,
    size: '1056×1408 PNG',
    width: 1056,
  },
  landscape: {
    aspect: 'landscape',
    height: 1024,
    size: '1536×1024 PNG',
    width: 1536,
  },
  portrait: {
    aspect: 'portrait',
    height: 1536,
    size: '1024×1536 PNG',
    width: 1024,
  },
  landscape_4_3: {
    aspect: 'landscape_4_3',
    height: 768,
    size: '1024×768 PNG',
    width: 1024,
  },
  portrait_3_4: {
    aspect: 'portrait_3_4',
    height: 1024,
    size: '768×1024 PNG',
    width: 768,
  },
  landscape_16_9: {
    aspect: 'landscape_16_9',
    height: 720,
    size: '1280×720 PNG',
    width: 1280,
  },
  portrait_9_16: {
    aspect: 'portrait_9_16',
    height: 1280,
    size: '720×1280 PNG',
    width: 720,
  },
}

/** Includes retired presets for existing browser history and editing ancestry. */
export function isImageAspect(value: unknown): value is ImageAspect {
  return typeof value === 'string' && Object.hasOwn(imageAspectMetadata, value)
}

export type SelectableImageAspect = Exclude<ImageAspect, 'xiaohongshu'>

/** New requests cannot revive retired history-only presets. */
export function isSelectableImageAspect(
  value: unknown
): value is SelectableImageAspect {
  return isImageAspect(value) && value !== 'xiaohongshu'
}

export type ImageGenerationResponse = {
  data?: Array<{ b64_json?: string }>
  diagnosticContext?: ImageDiagnosticContext
  generationId?: string
  delivery_token?: string
}

export type GeneratedImage = {
  model?: string
  lineage?: ImageLineage
  aspect: ImageAspect
  blob: Blob
  generationId: string
  height: number
  imageUrl: string
  size: string
  width: number
}

export const MAX_IMAGE_BATCH_COUNT = 10

export type ImageBatchDraft = {
  model: StudioImageModel
  prompt: string
  aspect: ImageAspect
  total: number
  quantity?: string
  reference?: ImageReferences
  source?: ImageEditSource
}

export type ImageGenerationState = {
  ownerId?: number | null
  images: GeneratedImage[]
  total: number
  draft?: ImageBatchDraft
  pauseReason?: 'paused' | 'interrupted'
  restored?: boolean
  completed?: number
  settling?: boolean
} & (
  | { status: 'idle'; imageUrl: null; error: null }
  | {
      status: 'generating'
      aspect: ImageAspect
      imageUrl: null
      error: null
    }
  | {
      status: 'success'
      imageUrl: string
      error: null
      generatedImage: GeneratedImage
    }
  | {
      status: 'paused'
      imageUrl: null
      error: string
    }
  | {
      status: 'error'
      imageUrl: null
      error: string
      diagnostic?: ImageDiagnostic
    }
)
