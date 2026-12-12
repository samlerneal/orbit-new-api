import { createRoot } from 'react-dom/client'

import '@/styles/index.css'

import i18n from '@/i18n/config'
import { useAuthStore } from '@/stores/auth-store'

import type { ImageGenerationRequest } from '../../hooks/use-image-generation'
import type { ImageContextTurn } from '../../lib/image-edit-context'
import { referenceImageFiles } from '../../lib/image-references'
import { ImageStudioWorkbench } from '../image-studio-workbench'

export { saveImageHistoryItem } from '../../lib/image-history'

export const calls: Array<{
  prompt: string
  context?: ImageContextTurn[]
  referenceHash?: string
  referenceHashes: string[]
  resultHash: string
}> = []

async function hash(bytes: ArrayBuffer) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')
}

const request: ImageGenerationRequest = async (
  prompt,
  aspect,
  _signal,
  reference,
  context
) => {
  const canvas = document.createElement('canvas')
  canvas.width = aspect === 'landscape' ? 1536 : 1024
  canvas.height = aspect === 'portrait' ? 1536 : 1024
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Missing canvas')
  ctx.fillStyle =
    ['red', 'blue', 'green', 'purple', 'orange', 'pink'][calls.length % 6] ??
    'red'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const png = canvas.toDataURL('image/png').split(',')[1] ?? ''
  const bytes = Uint8Array.from(atob(png), (character) =>
    character.charCodeAt(0)
  )
  calls.push({
    prompt,
    context,
    referenceHash: reference
      ? await hash(await referenceImageFiles(reference)[0].arrayBuffer())
      : undefined,
    referenceHashes: await Promise.all(
      referenceImageFiles(reference).map(async (file) =>
        hash(await file.arrayBuffer())
      )
    ),
    resultHash: await hash(bytes.buffer),
  })
  return { data: [{ b64_json: png }] }
}

export async function mount() {
  await i18n.changeLanguage('en')
  useAuthStore
    .getState()
    .auth.setUser({ id: 47, role: 1, username: 'local-edit-fixture' })
  useAuthStore.getState().auth.setBootstrapState('complete')
  const element = document.createElement('div')
  document.body.append(element)
  createRoot(element).render(<ImageStudioWorkbench requestImage={request} />)
}
