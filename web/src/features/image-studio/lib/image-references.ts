export const MAX_REFERENCE_IMAGES = 8
export const MAX_REFERENCE_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_REFERENCE_TOTAL_BYTES = 20 * 1024 * 1024
export const MAX_REFERENCE_EDGE = 4096

// A single File remains readable for already-persisted browser batches.
export type ImageReferences = File | File[]

export function referenceImageFiles(reference?: ImageReferences): File[] {
  if (!reference) return []
  return Array.isArray(reference) ? reference : [reference]
}

/** An empty upload selection is text-to-image, including restored drafts. */
export function normalizeImageReferences(
  reference?: ImageReferences
): ImageReferences | undefined {
  return Array.isArray(reference) && reference.length === 0
    ? undefined
    : reference
}

export function validReferenceFiles(files: File[]): boolean {
  return (
    files.length > 0 &&
    files.length <= MAX_REFERENCE_IMAGES &&
    files.every(
      (file) =>
        file instanceof Blob &&
        ['image/png', 'image/jpeg', 'image/webp'].includes(file.type) &&
        file.size > 0 &&
        file.size <= MAX_REFERENCE_IMAGE_BYTES
    ) &&
    files.reduce((total, file) => total + file.size, 0) <=
      MAX_REFERENCE_TOTAL_BYTES
  )
}
