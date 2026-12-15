import type {
  ImageDiagnostic,
  ImageDiagnosticContext,
} from './lib/image-diagnostics'
import type { ImageEditSource, ImageLineage } from './lib/image-edit-context'
import type { ImageReferences } from './lib/image-references'

export type ImageAspect = 'square' | 'xiaohongshu' | 'landscape' | 'portrait'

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
}

export type ImageGenerationResponse = {
  data?: Array<{ b64_json?: string }>
  diagnosticContext?: ImageDiagnosticContext
  generationId?: string
  delivery_token?: string
}

export type GeneratedImage = {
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
  model: 'gpt-image-2'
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
