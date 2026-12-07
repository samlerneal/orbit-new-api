import { api, type ApiRequestConfig } from '@/lib/api'

import { safeStudioError } from './lib/studio-funding'
import type { ImageAspect, ImageGenerationResponse } from './types'

export async function generateImage(
  prompt: string,
  aspect: ImageAspect,
  signal: AbortSignal,
  fundingRevision: string
): Promise<ImageGenerationResponse> {
  const config: ApiRequestConfig = {
    signal,
    skipErrorHandler: true,
    skipAuthRefresh: true,
    headers: { 'X-Image-Studio-Funding-Revision': fundingRevision },
  }
  try {
    const response = await api.post<ImageGenerationResponse>(
      '/pg/images/generations',
      { prompt, aspect },
      config
    )
    return response.data
  } catch (error) {
    const code = (
      error as { response?: { data?: { error?: { code?: string } } } }
    )?.response?.data?.error?.code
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
