import { useCallback, useEffect, useRef, useState } from 'react'

import {
  imageContextError,
  imageEditSource,
  type ImageEditSource,
} from '../lib/image-edit-context'

export const referenceImageErrorMessage =
  'Choose one valid PNG, JPEG or WebP image, up to 10 MB and 4096 pixels per side.'

export class ReferenceImageError extends Error {}

export function useReferenceImage(ownerId: number | null) {
  const [reference, setReference] = useState<{
    file: File
    url: string
    ownerId: number
    source?: ImageEditSource
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const revision = useRef(0)
  const owner = useRef(ownerId)
  owner.current = ownerId

  const invalidateSelection = useCallback(() => {
    revision.current++
  }, [])
  const clear = useCallback(() => {
    invalidateSelection()
    setReference(null)
    setError(null)
    setPending(false)
  }, [invalidateSelection])

  useEffect(() => {
    clear()
    return invalidateSelection
  }, [ownerId, clear, invalidateSelection])
  useEffect(
    () => () => {
      if (reference) URL.revokeObjectURL(reference.url)
    },
    [reference]
  )

  const select = async (files: File[], source?: ImageEditSource) => {
    const currentRevision = ++revision.current
    setReference(null)
    setError(null)
    setPending(true)
    try {
      const file = files[0]
      if (
        files.length !== 1 ||
        !file ||
        !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) ||
        file.size === 0 ||
        file.size > 10 * 1024 * 1024
      ) {
        throw new ReferenceImageError()
      }
      const bitmap = await createImageBitmap(file)
      const valid =
        bitmap.width > 0 &&
        bitmap.height > 0 &&
        bitmap.width <= 4096 &&
        bitmap.height <= 4096
      bitmap.close()
      if (!valid) throw new ReferenceImageError()
      if (
        currentRevision !== revision.current ||
        ownerId === null ||
        owner.current !== ownerId
      ) {
        return false
      }
      setReference({ file, url: URL.createObjectURL(file), ownerId, source })
      return true
    } catch {
      if (currentRevision === revision.current) {
        setError(referenceImageErrorMessage)
      }
      return false
    } finally {
      if (currentRevision === revision.current) setPending(false)
    }
  }

  const selectVersion = async (
    image: Parameters<typeof imageEditSource>[0] & { blob: Blob }
  ) => {
    try {
      if (ownerId === null) throw new Error(imageContextError)
      const source = imageEditSource(image, ownerId)
      return await select(
        [new File([image.blob], 'reference.png', { type: image.blob.type })],
        source
      )
    } catch {
      clear()
      setError(imageContextError)
      return false
    }
  }

  return {
    reference: reference?.ownerId === ownerId ? reference : null,
    error,
    pending,
    clear,
    select,
    selectVersion,
  }
}
