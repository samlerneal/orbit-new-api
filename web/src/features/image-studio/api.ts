import { api, type ApiRequestConfig } from '@/lib/api'

import {
  ReferenceImageError,
  referenceImageErrorMessage,
} from './hooks/use-reference-image'
import { safeStudioError } from './lib/studio-funding'
import type { ImageAspect, ImageGenerationResponse } from './types'

export async function generateImage(
  prompt: string,
  aspect: ImageAspect,
  signal: AbortSignal,
  fundingRevision: string,
  reference?: File
): Promise<ImageGenerationResponse> {
  const config: ApiRequestConfig = {
    signal,
    skipErrorHandler: true,
    skipAuthRefresh: true,
    headers: { 'X-Image-Studio-Funding-Revision': fundingRevision },
  }
  let body: FormData | { prompt: string; aspect: ImageAspect } = {
    prompt,
    aspect,
  }
  if (reference) {
    body = new FormData()
    body.append('prompt', prompt)
    body.append('aspect', aspect)
    body.append('image', reference)
    // The browser supplies the multipart boundary; never inherit JSON encoding.
    config.headers = { ...config.headers, 'Content-Type': undefined }
  }
  try {
    const response = await api.post<ImageGenerationResponse>(
      reference ? '/pg/images/edits' : '/pg/images/generations',
      body,
      config
    )
    return response.data
  } catch (error) {
    const code = (
      error as { response?: { data?: { error?: { code?: string } } } }
    )?.response?.data?.error?.code
    if (code === 'IMAGE_STUDIO_REFERENCE_INVALID') {
      throw new ReferenceImageError(referenceImageErrorMessage)
    }
    if (
      code?.startsWith('IMAGE_STUDIO_KEY_') ||
      code === 'IMAGE_STUDIO_FUNDING_CHANGED' ||
      code === 'IMAGE_STUDIO_SESSION_REQUIRED'
    ) {
      throw safeStudioError(error)
    }
    // Do not retain an axios error that contains request headers/credentials.
    throw new Error('Image generation failed')
  }
}
