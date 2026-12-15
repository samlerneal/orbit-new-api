import { useEffect, useRef, useState } from 'react'

import {
  LEGACY_IMAGE_MODEL,
  type StudioImageModel,
} from '@/lib/image-studio-models'

import {
  imageDiagnosticContext,
  imageDiagnosticErrorName,
  ImageRequestError,
  type ImageDiagnostic,
  type ImageDiagnosticCode,
  type ImageDiagnosticContext,
} from '../lib/image-diagnostics'
import {
  createImageLineage,
  imageContextError,
  type ImageContextTurn,
  type ImageEditSource,
} from '../lib/image-edit-context'
import {
  createImageBlob,
  decodePngDimensions,
  revokeImageObjectUrl,
} from '../lib/image-generation'
import {
  referenceImageFiles,
  type ImageReferences,
} from '../lib/image-references'
import {
  createRecoverableImageBatch,
  type ImageBatchScope,
} from '../lib/recoverable-image-batch'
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
  reference?: ImageReferences,
  context?: ImageContextTurn[],
  model?: StudioImageModel
) => Promise<ImageGenerationResponse>

export type ImageGenerationSuccessHandler = (
  generatedImage: GeneratedImage,
  prompt: string
) => unknown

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
    reference?: ImageReferences,
    count = 1,
    source?: ImageEditSource,
    model: StudioImageModel = LEGACY_IMAGE_MODEL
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
    let diagnosticCode: ImageDiagnosticCode = 'IMAGE_NETWORK_ERROR'
    let diagnosticContext: ImageDiagnosticContext = {}
    try {
      if (source && !referenceImageFiles(reference).length) {
        throw new Error(imageContextError)
      }
      const lineage = createImageLineage(
        prompt,
        aspect,
        crypto.randomUUID(),
        source
      )
      for (let index = 0; index < count; index += 1) {
        if (controller !== activeController) return false
        diagnosticCode = 'IMAGE_NETWORK_ERROR'
        diagnosticContext = {}
        const response = await batchRequest(
          prompt,
          aspect,
          activeController.signal,
          reference,
          source?.context,
          model
        )
        if (controller !== activeController) return false
        diagnosticContext = imageDiagnosticContext(
          response.diagnosticContext?.requestId,
          response.diagnosticContext?.httpStatus
        )
        diagnosticCode = 'IMAGE_DATA_INVALID'
        const blob = createImageBlob(response.data?.[0]?.b64_json || '')
        diagnosticCode = 'IMAGE_DECODE_FAILED'
        const dimensions = await decodePngDimensions(blob)
        if (
          controller !== activeController ||
          activeController.signal.aborted
        ) {
          return false
        }
        diagnosticCode = 'IMAGE_SIZE_MISMATCH'
        const expected = imageAspectMetadata[aspect]
        if (
          dimensions.width !== expected.width ||
          dimensions.height !== expected.height
        ) {
          throw new Error('Invalid image response')
        }
        diagnosticCode = 'IMAGE_DISPLAY_FAILED'
        const generationId = crypto.randomUUID()
        const imageUrl = URL.createObjectURL(blob)
        const generatedImage = {
          model,
          lineage,
          aspect,
          blob,
          generationId,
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
      if (cause instanceof Error && cause.message === imageContextError) {
        message = imageContextError
      }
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
      let diagnostic: ImageDiagnostic | undefined
      if (
        !activeController.signal.aborted &&
        !(cause instanceof StudioFundingError) &&
        !(cause instanceof ReferenceImageError)
      ) {
        diagnostic = {
          code: diagnosticCode,
          ...diagnosticContext,
          errorName: imageDiagnosticErrorName(cause),
        }
        if (cause instanceof ImageRequestError) diagnostic = cause.diagnostic
      }
      publishState({
        status: 'error',
        imageUrl: null,
        error: message,
        diagnostic,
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
  onSuccess?: ImageGenerationSuccessHandler,
  recovery?: ImageBatchScope
) {
  const [state, setState] = useState<ImageGenerationState>(initialState)
  const lifecycleRef = useRef<ReturnType<
    typeof createImageGenerationLifecycle | typeof createRecoverableImageBatch
  > | null>(null)
  const recoveryRef = useRef(recovery)
  recoveryRef.current = recovery

  if (!lifecycleRef.current) {
    lifecycleRef.current = recovery
      ? createRecoverableImageBatch(
          () => recoveryRef.current ?? { ownerId: null, fundingRevision: '' },
          setState,
          onSuccess
        )
      : createImageGenerationLifecycle(requestImage, setState, onSuccess)
  }
  if ('setRequestImage' in lifecycleRef.current) {
    lifecycleRef.current.setRequestImage(requestImage)
  }
  lifecycleRef.current.setSuccessHandler(onSuccess)

  useEffect(() => {
    const lifecycle = lifecycleRef.current
    if (lifecycle && 'activate' in lifecycle) lifecycle.activate()
    return () => lifecycle?.dispose()
  }, [])
  useEffect(() => {
    const lifecycle = lifecycleRef.current
    if (!lifecycle || !('recover' in lifecycle) || recovery?.ownerId == null) {
      return
    }
    lifecycle.invalidateCurrentImage()
    void lifecycle.recover()
    const visibility = () => {
      if (document.visibilityState === 'hidden') lifecycle.stopWaiting()
      else void lifecycle.recover()
    }
    const leaving = () => lifecycle.stopWaiting()
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', leaving)
    return () => {
      lifecycle.stopWaiting()
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', leaving)
    }
  }, [recovery?.ownerId])

  return {
    state,
    generate: lifecycleRef.current.generate,
    invalidateCurrentImage: lifecycleRef.current.invalidateCurrentImage,
    removeImage: lifecycleRef.current.removeImage,
    stopWaiting: lifecycleRef.current.stopWaiting,
    resume:
      'resume' in lifecycleRef.current
        ? lifecycleRef.current.resume
        : undefined,
    pause:
      'pause' in lifecycleRef.current
        ? lifecycleRef.current.pause
        : lifecycleRef.current.stopWaiting,
    updateDraft:
      'updateDraft' in lifecycleRef.current
        ? lifecycleRef.current.updateDraft
        : undefined,
    endBatch:
      'endBatch' in lifecycleRef.current
        ? lifecycleRef.current.endBatch
        : undefined,
  }
}
