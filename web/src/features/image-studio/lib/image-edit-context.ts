import type { ImageAspect } from '../types'

export type ImageContextTurn = { prompt: string; aspect: ImageAspect }
export type ImageLineage = {
  seriesId: string
  parentId?: string
  context: ImageContextTurn[]
}
export type ImageEditSource = ImageLineage & { parentId: string }

// Mirrored by middleware/image_studio_edit_context.go. Never truncate silently:
// losing an early constraint would turn a continuation into a different task.
const MAX_CONTEXT_CHARACTERS = 32768
const MAX_CONTEXT_TURNS = 64
export const imageContextError =
  'This image’s editing context is invalid or too long. Start a new task to continue.'

export function isImageLineage(value: unknown): value is ImageLineage {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<ImageLineage>
  if (
    typeof item.seriesId !== 'string' ||
    !item.seriesId ||
    item.seriesId.length > 160 ||
    (item.parentId !== undefined &&
      (typeof item.parentId !== 'string' ||
        !item.parentId ||
        item.parentId.length > 160)) ||
    !Array.isArray(item.context) ||
    !item.context.length ||
    item.context.length > MAX_CONTEXT_TURNS
  ) {
    return false
  }
  let characters = 0
  for (const turn of item.context) {
    if (
      !turn ||
      typeof turn.prompt !== 'string' ||
      !turn.prompt.trim() ||
      !['square', 'landscape', 'portrait', 'xiaohongshu'].includes(turn.aspect)
    ) {
      return false
    }
    const length = [...turn.prompt].length
    characters += length
    if (length > 4000 || characters > MAX_CONTEXT_CHARACTERS) return false
  }
  return true
}

/** Snapshot only the selected version's branch; siblings are never consulted. */
export function imageEditSource(
  image: {
    id: string
    ownerId: number
    prompt: string
    aspect: ImageAspect
    lineage?: ImageLineage
  },
  ownerId: number
): ImageEditSource {
  if (image.ownerId !== ownerId) throw new Error(imageContextError)
  const lineage = image.lineage ?? {
    seriesId: image.id,
    context: [{ prompt: image.prompt, aspect: image.aspect }],
  }
  if (!isImageLineage(lineage)) throw new Error(imageContextError)
  return {
    seriesId: lineage.seriesId,
    parentId: image.id,
    context: lineage.context.map((turn) => ({ ...turn })),
  }
}

/** The snapshot is persisted with each result and with interrupted batches. */
export function createImageLineage(
  prompt: string,
  aspect: ImageAspect,
  seriesId: string,
  source?: ImageEditSource
): ImageLineage {
  if (source && (!isImageLineage(source) || !source.parentId)) {
    throw new Error(imageContextError)
  }
  const lineage: ImageLineage = {
    seriesId: source?.seriesId ?? seriesId,
    parentId: source?.parentId,
    context: [
      ...(source?.context ?? []).map((turn) => ({ ...turn })),
      { prompt, aspect },
    ],
  }
  if (!isImageLineage(lineage)) throw new Error(imageContextError)
  return lineage
}

export function imageSeriesId(image: {
  id: string
  lineage?: ImageLineage
}): string {
  return isImageLineage(image.lineage) ? image.lineage.seriesId : image.id
}

/** History is newest first; keep one cover per series, not one per round. */
export function imageSeriesCovers<
  T extends { id: string; lineage?: ImageLineage },
>(images: T[]): T[] {
  const seen = new Set<string>()
  return images.filter((image) => {
    const id = imageSeriesId(image)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}
