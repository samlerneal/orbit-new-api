import { useCallback, useEffect, useRef, useState } from 'react'

import {
  imageContextError,
  imageEditSource,
  isImageLineage,
  type ImageEditSource,
} from '../lib/image-edit-context'
import {
  MAX_REFERENCE_EDGE,
  validReferenceFiles,
} from '../lib/image-references'

export const referenceImageErrorMessage =
  'Choose up to 8 valid PNG, JPEG or WebP images, up to 10 MB each, 20 MB total and 4096 pixels per side.'

export class ReferenceImageError extends Error {}

type ReferenceImage = {
  file: File
  url: string
  ownerId: number
  source?: ImageEditSource
}

export function useReferenceImage(ownerId: number | null) {
  const [references, setReferences] = useState<ReferenceImage[]>([])
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const revision = useRef(0)
  const owner = useRef(ownerId)
  const urls = useRef(new Set<string>())
  owner.current = ownerId

  const invalidateSelection = useCallback(() => {
    revision.current++
  }, [])
  const clear = useCallback(() => {
    invalidateSelection()
    setReferences([])
    setError(null)
    setPending(false)
  }, [invalidateSelection])

  useEffect(() => {
    clear()
    return invalidateSelection
  }, [ownerId, clear, invalidateSelection])
  useEffect(() => {
    const retained = new Set(references.map((image) => image.url))
    for (const url of urls.current) {
      if (!retained.has(url)) {
        URL.revokeObjectURL(url)
        urls.current.delete(url)
      }
    }
  }, [references])
  useEffect(() => {
    const allocated = urls.current
    return () => {
      for (const url of allocated) URL.revokeObjectURL(url)
      allocated.clear()
    }
  }, [])

  const remove = (url: string) => {
    invalidateSelection()
    setReferences((images) => images.filter((image) => image.url !== url))
    setError(null)
    setPending(false)
  }

  const select = async (files: File[], source?: ImageEditSource) => {
    const currentRevision = ++revision.current
    setError(null)
    setPending(true)
    try {
      const previous = source
        ? []
        : references.filter((image) => image.ownerId === ownerId)
      if (
        !files.length ||
        !validReferenceFiles([...previous.map((image) => image.file), ...files])
      ) {
        throw new ReferenceImageError()
      }
      // Decode sequentially so phone memory does not grow with the image count.
      for (const file of files) {
        const bitmap = await createImageBitmap(file)
        const valid =
          bitmap.width > 0 &&
          bitmap.height > 0 &&
          bitmap.width <= MAX_REFERENCE_EDGE &&
          bitmap.height <= MAX_REFERENCE_EDGE
        bitmap.close()
        if (!valid) throw new ReferenceImageError()
        if (currentRevision !== revision.current) return false
      }
      if (
        currentRevision !== revision.current ||
        ownerId === null ||
        owner.current !== ownerId
      ) {
        return false
      }
      const added = files.map((file) => {
        const url = URL.createObjectURL(file)
        urls.current.add(url)
        return { file, url, ownerId, source }
      })
      setReferences([...previous, ...added])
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

  // These Files were validated before the browser checkpoint was written. Restore
  // the complete selection atomically, without appending or losing branch context.
  const restore = useCallback(
    (files: File[], source?: ImageEditSource) => {
      invalidateSelection()
      const currentOwner = owner.current
      if (currentOwner === null) return
      if (
        (files.length && !validReferenceFiles(files)) ||
        (source && (!files.length || !isImageLineage(source)))
      ) {
        setError(referenceImageErrorMessage)
        return
      }
      const restored = files.map((file, index) => {
        const url = URL.createObjectURL(file)
        urls.current.add(url)
        return {
          file,
          url,
          ownerId: currentOwner,
          source: index === 0 ? source : undefined,
        }
      })
      setReferences(restored)
      setError(null)
      setPending(false)
    },
    [invalidateSelection]
  )

  return {
    references: references.filter((image) => image.ownerId === ownerId),
    error,
    pending,
    clear,
    dismissError: () => setError(null),
    remove,
    select,
    selectVersion,
    restore,
  }
}
