import { useEffect, useRef, useState } from 'react'

import {
  createImageBlob,
  decodePngDimensions,
  revokeImageObjectUrl,
} from '../lib/image-generation'
import { StudioFundingError } from '../lib/studio-funding'
import {
  imageAspectMetadata,
  MAX_IMAGE_BATCH_COUNT,
  type GeneratedImage,
  type ImageAspect,
  type ImageGenerationResponse,
  type ImageGenerationState,
} from '../types'
import { ReferenceImageError } from './use-reference-image'

const initialState: ImageGenerationState = {
  status: 'idle',
  imageUrl: null,
  error: null,
  images: [],
  total: 0,
}

export type ImageGenerationRequest = (
  prompt: string,
  aspect: ImageAspect,
  signal: AbortSignal,
  reference?: File
) => Promise<ImageGenerationResponse>

export type ImageGenerationSuccessHandler = (
  generatedImage: GeneratedImage,
  prompt: string
) => void

export function createImageGenerationLifecycle(
  requestImage: ImageGenerationRequest,
  onStateChange: (state: ImageGenerationState) => void,
  onSuccess?: ImageGenerationSuccessHandler
) {
  let currentRequest = requestImage
  let currentSuccessHandler = onSuccess
  let controller: AbortController | null = null
  let images: GeneratedImage[] = []
  let state = initialState

  const publishState = (nextState: ImageGenerationState) => {
    state = nextState
    onStateChange(state)
  }

  const clearImage = () => {
    images.forEach((image) => revokeImageObjectUrl(image.imageUrl))
    images = []
  }

  const generate = async (
    prompt: string,
    aspect: ImageAspect,
    reference?: File,
    count = 1
  ) => {
    if (controller) return false
    if (
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_IMAGE_BATCH_COUNT
    ) {
      return false
    }
    clearImage()
    const activeController = new AbortController()
    controller = activeController
    // Keep the original billing revision/request closure for the entire batch.
    const batchRequest = currentRequest
    publishState({
      status: 'generating',
      aspect,
      imageUrl: null,
      error: null,
      images,
      total: count,
    })
    try {
      for (let index = 0; index < count; index += 1) {
        if (controller !== activeController) return false
        const response = await batchRequest(
          prompt,
          aspect,
          activeController.signal,
          reference
        )
        if (controller !== activeController) return false
        const blob = createImageBlob(response.data?.[0]?.b64_json || '')
        const dimensions = await decodePngDimensions(blob)
        if (
          controller !== activeController ||
          activeController.signal.aborted
        ) {
          return false
        }
        const expected = imageAspectMetadata[aspect]
        if (
          dimensions.width !== expected.width ||
          dimensions.height !== expected.height
        ) {
          throw new Error('Invalid image response')
        }
        const imageUrl = URL.createObjectURL(blob)
        const generatedImage = {
          aspect,
          blob,
          generationId: crypto.randomUUID(),
          height: dimensions.height,
          imageUrl,
          size: `${dimensions.width}×${dimensions.height} PNG`,
          width: dimensions.width,
        }
        images = [...images, generatedImage]
        publishState({
          status: 'generating',
          aspect,
          imageUrl: null,
          error: null,
          images,
          total: count,
        })
        currentSuccessHandler?.(generatedImage, prompt)
      }
      if (controller !== activeController) return false
      const generatedImage = images.at(-1)
      if (!generatedImage) return false
      publishState({
        status: 'success',
        imageUrl: generatedImage.imageUrl,
        error: null,
        generatedImage,
        images,
        total: count,
      })
      return true
    } catch (cause) {
      if (controller !== activeController) return false
      let message = 'We could not generate that image. Please try again later.'
      if (
        cause instanceof StudioFundingError ||
        cause instanceof ReferenceImageError
      ) {
        message = cause.message
      }
      if (activeController.signal.aborted) {
        message =
          'The request may still be processing. You can generate again when ready.'
      }
      publishState({
        status: 'error',
        imageUrl: null,
        error: message,
        images,
        total: count,
      })
      return false
    } finally {
      if (controller === activeController) controller = null
    }
  }

  const stopWaiting = () => {
    if (!controller) return
    controller.abort()
    publishState({
      status: 'error',
      imageUrl: null,
      error:
        'The request may still be processing. You can generate again when ready.',
      images,
      total: state.total,
    })
    controller = null
  }

  const dispose = () => {
    controller?.abort()
    controller = null
    clearImage()
    publishState(initialState)
  }

  const invalidateCurrentImage = () => {
    controller?.abort()
    controller = null
    clearImage()
    publishState(initialState)
  }

  return {
    dispose,
    generate,
    getState: () => state,
    invalidateCurrentImage,
    removeImage: (generationId: string) => {
      if (controller) return
      const removed = images.find(
        (image) => image.generationId === generationId
      )
      if (!removed) return
      revokeImageObjectUrl(removed.imageUrl)
      images = images.filter((image) => image !== removed)
      if (!images.length) publishState(initialState)
      else if (state.status === 'success') {
        const generatedImage = images.at(-1)
        if (!generatedImage) return
        publishState({
          ...state,
          images,
          generatedImage,
          imageUrl: generatedImage.imageUrl,
        })
      } else publishState({ ...state, images })
    },
    setRequestImage: (nextRequest: ImageGenerationRequest) => {
      currentRequest = nextRequest
    },
    setSuccessHandler: (
      nextSuccessHandler: ImageGenerationSuccessHandler | undefined
    ) => {
      currentSuccessHandler = nextSuccessHandler
    },
    stopWaiting,
  }
}

export function useImageGeneration(
  requestImage: ImageGenerationRequest,
  onSuccess?: ImageGenerationSuccessHandler
) {
  const [state, setState] = useState<ImageGenerationState>(initialState)
  const lifecycleRef = useRef<ReturnType<
    typeof createImageGenerationLifecycle
  > | null>(null)

  if (!lifecycleRef.current) {
    lifecycleRef.current = createImageGenerationLifecycle(
      requestImage,
      setState,
      onSuccess
    )
  }
  lifecycleRef.current.setRequestImage(requestImage)
  lifecycleRef.current.setSuccessHandler(onSuccess)

  useEffect(() => () => lifecycleRef.current?.dispose(), [])

  return {
    state,
    generate: lifecycleRef.current.generate,
    invalidateCurrentImage: lifecycleRef.current.invalidateCurrentImage,
    removeImage: lifecycleRef.current.removeImage,
    stopWaiting: lifecycleRef.current.stopWaiting,
  }
}
