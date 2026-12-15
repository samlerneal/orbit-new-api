import { api, getFreshAuthHeaders, type ApiRequestConfig } from '@/lib/api'
import {
  isStudioImageModel,
  type StudioImageModel,
} from '@/lib/image-studio-models'
import { useAuthStore } from '@/stores/auth-store'

import {
  ReferenceImageError,
  referenceImageErrorMessage,
} from './hooks/use-reference-image'
import {
  imageDiagnosticContext,
  ImageRequestError,
} from './lib/image-diagnostics'
import type { ImageContextTurn } from './lib/image-edit-context'
import {
  referenceImageFiles,
  type ImageReferences,
} from './lib/image-references'
import {
  safeStudioError,
  StudioFundingError,
  studioFundingMessage,
} from './lib/studio-funding'
import {
  isSelectableImageAspect,
  type ImageAspect,
  type ImageGenerationResponse,
} from './types'

export async function prepareImageStudioRequest(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
  const initialAuth = useAuthStore.getState().auth
  const userId = initialAuth.user?.id
  const sessionId = initialAuth.session?.sid
  const sessionMessage = studioFundingMessage('IMAGE_STUDIO_SESSION_REQUIRED')
  if (!userId || !sessionId) throw new StudioFundingError(sessionMessage)

  // Renew before sending: retrying a paid POST after a 401 risks a second charge.
  try {
    await getFreshAuthHeaders()
  } catch {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    const current = useAuthStore.getState().auth
    throw new StudioFundingError(
      current.user?.id === userId && current.session?.sid === sessionId
        ? 'Network connection failed or server not responding'
        : sessionMessage
    )
  }
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
  const current = useAuthStore.getState().auth
  if (current.user?.id !== userId || current.session?.sid !== sessionId) {
    throw new StudioFundingError(sessionMessage)
  }
}

export async function generateImage(
  prompt: string,
  aspect: ImageAspect,
  signal: AbortSignal,
  fundingRevision: string,
  reference?: ImageReferences,
  context?: ImageContextTurn[],
  model?: StudioImageModel
): Promise<ImageGenerationResponse> {
  if (model !== undefined && !isStudioImageModel(model)) {
    throw new Error('Unsupported image model')
  }
  if (!isSelectableImageAspect(aspect)) {
    throw new Error('Unsupported image aspect')
  }
  await prepareImageStudioRequest(signal)

  const config: ApiRequestConfig = {
    signal,
    skipErrorHandler: true,
    skipAuthRefresh: true,
    headers: { 'X-Image-Studio-Funding-Revision': fundingRevision },
  }
  let body:
    | FormData
    | { prompt: string; aspect: ImageAspect; model?: StudioImageModel } = {
    prompt,
    aspect,
    model,
  }
  if (reference) {
    body = new FormData()
    body.append('prompt', prompt)
    body.append('aspect', aspect)
    if (model) body.append('model', model)
    for (const file of referenceImageFiles(reference)) {
      body.append('image', file)
    }
    if (context?.length) body.append('context', JSON.stringify(context))
    // The browser supplies the multipart boundary; never inherit JSON encoding.
    config.headers = { ...config.headers, 'Content-Type': undefined }
  }
  try {
    const response = await api.post<ImageGenerationResponse>(
      reference ? '/pg/images/edits' : '/pg/images/generations',
      body,
      config
    )
    return {
      data: response.data?.data,
      diagnosticContext: imageDiagnosticContext(
        response.headers['x-oneapi-request-id'],
        response.status
      ),
    }
  } catch (error) {
    const response = (
      error as {
        response?: { status?: unknown; headers?: Record<string, unknown> }
      } | null
    )?.response
    const code = (
      error as { response?: { data?: { error?: { code?: string } } } }
    )?.response?.data?.error?.code
    if (code === 'IMAGE_STUDIO_REFERENCE_INVALID') {
      throw new ReferenceImageError(referenceImageErrorMessage)
    }
    if (
      code?.startsWith('IMAGE_STUDIO_KEY_') ||
      code === 'IMAGE_STUDIO_FUNDING_CHANGED' ||
      code === 'IMAGE_STUDIO_SESSION_REQUIRED' ||
      response?.status === 401
    ) {
      throw safeStudioError(error)
    }
    const context = imageDiagnosticContext(
      response?.headers?.['x-oneapi-request-id'],
      response?.status
    )
    throw new ImageRequestError({
      code: context.httpStatus ? 'IMAGE_HTTP_ERROR' : 'IMAGE_NETWORK_ERROR',
      ...context,
    })
  }
}
