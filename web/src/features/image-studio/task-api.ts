import { isAxiosError } from 'axios'

import { api, type ApiRequestConfig } from '@/lib/api'
import {
  isStudioImageModel,
  type StudioImageModel,
} from '@/lib/image-studio-models'

import { prepareImageStudioRequest } from './api'
import { imageDiagnosticContext } from './lib/image-diagnostics'
import type { ImageContextTurn } from './lib/image-edit-context'
import {
  referenceImageFiles,
  type ImageReferences,
} from './lib/image-references'
import {
  isSelectableImageAspect,
  type ImageAspect,
  type ImageGenerationResponse,
} from './types'

export type ImageTaskStatus = {
  id: string
  protocol?: number
  state:
    | 'running'
    | 'ready'
    | 'failed'
    | 'uncertain'
    | 'received'
    | 'expired'
    | 'not_started'
    | 'cancelled'
  has_result: boolean
  expires_at: number
  request_id?: string
}

export class ImageTaskError extends Error {
  constructor(public readonly state: ImageTaskStatus['state']) {
    super(
      'Image task status could not be confirmed. No new image was requested.'
    )
  }
}

export async function imageTaskRequest(
  device: string,
  signal: AbortSignal,
  protocol: 0 | 2 = 2
): Promise<ApiRequestConfig> {
  await prepareImageStudioRequest(signal)
  return {
    signal,
    skipAuthRefresh: true,
    skipErrorHandler: true,
    headers: {
      'X-Image-Studio-Device': device,
      ...(protocol === 2 ? { 'X-Image-Studio-Protocol': '2' } : {}),
    },
  }
}

export async function submitImageTask(
  id: string,
  device: string,
  prompt: string,
  aspect: ImageAspect,
  fundingRevision: string,
  signal: AbortSignal,
  reference?: ImageReferences,
  context?: ImageContextTurn[],
  model?: StudioImageModel
): Promise<void> {
  if (model !== undefined && !isStudioImageModel(model)) {
    throw new Error('Unsupported image model')
  }
  if (!isSelectableImageAspect(aspect)) {
    throw new Error('Unsupported image aspect')
  }
  const files = referenceImageFiles(reference)
  const config = await imageTaskRequest(device, signal)
  config.headers = {
    ...config.headers,
    'X-Image-Task-Id': id,
    'X-Image-Studio-Funding-Revision': fundingRevision,
  }
  let body:
    | FormData
    | { prompt: string; aspect: ImageAspect; model?: StudioImageModel } = {
    prompt,
    aspect,
    model,
  }
  if (files.length) {
    body = new FormData()
    body.append('prompt', prompt)
    body.append('aspect', aspect)
    if (model) body.append('model', model)
    for (const file of files) {
      body.append('image', file)
    }
    if (context?.length) body.append('context', JSON.stringify(context))
    config.headers = { ...config.headers, 'Content-Type': undefined }
  }
  // Never retry a submission, even when the HTTP acknowledgement is lost.
  await api.post(
    `/pg/image-tasks/${files.length ? 'edits' : 'generations'}`,
    body,
    config
  )
}

export async function receiveImageTask(
  id: string,
  device: string,
  signal: AbortSignal,
  protocol: 0 | 2 = 2
): Promise<ImageGenerationResponse> {
  while (!signal.aborted) {
    const config = await imageTaskRequest(device, signal, protocol)
    let task: ImageTaskStatus
    try {
      task = (await api.get<ImageTaskStatus>(`/pg/image-tasks/${id}`, config))
        .data
    } catch (error) {
      if (!isAxiosError(error) || error.response?.status !== 404) throw error
      // Seal a missing ID, so a delayed original POST cannot start after we
      // have declared it unsubmitted. This endpoint never generates an image.
      task = (
        await api.put<ImageTaskStatus>(
          `/pg/image-tasks/${id}/reconcile`,
          {},
          config
        )
      ).data
    }
    if (task.id !== id) throw new ImageTaskError('uncertain')
    if (protocol === 0 && task.protocol === 2) {
      throw new ImageTaskError('uncertain')
    }
    if (
      (task.state === 'ready' || task.state === 'uncertain') &&
      task.has_result
    ) {
      const result = await api.get<ImageGenerationResponse>(
        `/pg/image-tasks/${id}/result`,
        config
      )
      return {
        data: result.data.data,
        delivery_token: result.data.delivery_token,
        generationId: id,
        diagnosticContext: imageDiagnosticContext(
          task.request_id,
          result.status
        ),
      }
    }
    if (task.state !== 'running') {
      throw new ImageTaskError(task.state)
    }
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer)
        reject(new DOMException('Aborted', 'AbortError'))
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort)
        resolve()
      }, 1500)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }
  throw new DOMException('Aborted', 'AbortError')
}

/** Read-only migration of tasks charged under the previous billing contract. */
export async function legacyImageTaskStatus(
  id: string,
  device: string,
  signal: AbortSignal
): Promise<ImageTaskStatus> {
  try {
    return (
      await api.get<ImageTaskStatus>(
        `/pg/image-tasks/${id}`,
        await imageTaskRequest(device, signal, 0)
      )
    ).data
  } catch (error) {
    if (!isAxiosError(error) || error.response?.status !== 404) throw error
    return {
      id,
      state: 'not_started',
      has_result: false,
      expires_at: 0,
      protocol: 0,
    }
  }
}

export async function acknowledgeLegacyImageTask(
  id: string,
  device: string,
  signal: AbortSignal
): Promise<void> {
  await api.put(
    `/pg/image-tasks/${id}/receipt`,
    {},
    await imageTaskRequest(device, signal, 0)
  )
}

export async function acknowledgeImageTask(
  id: string,
  device: string,
  deliveryToken: string,
  signal: AbortSignal
): Promise<ImageTaskStatus> {
  return (
    await api.put<ImageTaskStatus>(
      `/pg/image-tasks/${id}/receipt`,
      { delivery_token: deliveryToken },
      await imageTaskRequest(device, signal)
    )
  ).data
}

export async function cancelImageTask(
  id: string,
  device: string,
  signal: AbortSignal
): Promise<ImageTaskStatus> {
  return (
    await api.delete<ImageTaskStatus>(
      `/pg/image-tasks/${id}`,
      await imageTaskRequest(device, signal)
    )
  ).data
}

export async function renewImageTaskLease(
  id: string,
  device: string,
  signal: AbortSignal
): Promise<void> {
  const task = (
    await api.put<ImageTaskStatus>(
      `/pg/image-tasks/${id}/lease`,
      {},
      await imageTaskRequest(device, signal)
    )
  ).data
  if (task.id !== id || !['running', 'ready'].includes(task.state)) {
    throw new ImageTaskError(task.state)
  }
}
