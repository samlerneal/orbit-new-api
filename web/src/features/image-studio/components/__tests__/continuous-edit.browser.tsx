import { type ReactNode, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import '@/styles/index.css'

import { ThemeProvider, useTheme } from '@/context/theme-provider'
import i18n from '@/i18n/config'
import { useAuthStore } from '@/stores/auth-store'

import type { ImageGenerationRequest } from '../../hooks/use-image-generation'
import type { ImageContextTurn } from '../../lib/image-edit-context'
import { referenceImageFiles } from '../../lib/image-references'
import { imageBatchDependencies } from '../../lib/recoverable-image-batch'
import { imageAspectMetadata, type ImageAspect } from '../../types'
import { ImageStudioWorkbench } from '../image-studio-workbench'

export { saveImageHistoryItem } from '../../lib/image-history'
export { loadImageBatch } from '../../lib/image-batch-storage'

let root: Root | undefined
let applyTheme: ((theme: 'light' | 'dark') => void) | undefined
// oxlint-disable-next-line react/only-export-components -- This browser fixture exports test controls, not a hot-reloaded app entry.
function ThemeControl(props: { children: ReactNode }) {
  const { setTheme } = useTheme()
  useEffect(() => {
    applyTheme = setTheme
    return () => {
      applyTheme = undefined
    }
  }, [setTheme])
  return props.children
}
export function changeTheme(dark: boolean) {
  applyTheme?.(dark ? 'dark' : 'light')
}
function renderWorkbench(recoverable = false) {
  root?.unmount()
  const element = document.createElement('div')
  document.body.replaceChildren(element)
  root = createRoot(element)
  root.render(
    <ThemeProvider defaultTheme='light' storageKey='image-ui-test-theme'>
      <ThemeControl>
        <ImageStudioWorkbench
          requestImage={request}
          recoverable={recoverable}
        />
      </ThemeControl>
    </ThemeProvider>
  )
}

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
  canvas.width = imageAspectMetadata[aspect].width
  canvas.height = imageAspectMetadata[aspect].height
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
  renderWorkbench()
}

// Only transport is controlled. The workbench, runner, decoding and IndexedDB
// remain real so pause/reload tests exercise the production state path.
export const tasks: Array<{
  id: string
  prompt: string
  aspect: ImageAspect
  references: number
  context?: ImageContextTurn[]
}> = []
const results = new Map<
  string,
  {
    resolve: (value: Awaited<ReturnType<ImageGenerationRequest>>) => void
    reject: (error: Error) => void
  }
>()
const received = new Set<string>()
let releaseCancellation: (() => void) | undefined
let cancellationGate: Promise<void> | undefined
export function holdCancellation() {
  cancellationGate = new Promise((resolve) => {
    releaseCancellation = resolve
  })
}
export function finishCancellation() {
  releaseCancellation?.()
  cancellationGate = undefined
}
export async function completeTask(id: string) {
  const task = tasks.find((item) => item.id === id)
  if (!task) throw new Error('Unknown task')
  const result = await request(
    task.prompt,
    task.aspect,
    new AbortController().signal
  )
  results
    .get(id)
    ?.resolve({ ...result, generationId: id, delivery_token: `proof-${id}` })
}
export async function mountRecoverable() {
  imageBatchDependencies.submit = async (
    id,
    _device,
    prompt,
    aspect,
    _funding,
    _signal,
    references,
    context
  ) => {
    tasks.push({
      id,
      prompt,
      aspect,
      references: referenceImageFiles(references).length,
      context,
    })
  }
  imageBatchDependencies.receive = async (id, _device, signal) =>
    new Promise((resolve, reject) => {
      results.set(id, { resolve, reject })
      signal.addEventListener(
        'abort',
        () => reject(new DOMException('Aborted', 'AbortError')),
        { once: true }
      )
    })
  imageBatchDependencies.acknowledge = async (id) => {
    received.add(id)
    return { id, state: 'received', has_result: false, expires_at: 0 }
  }
  imageBatchDependencies.cancel = async (id) => {
    await cancellationGate
    return {
      id,
      state: received.has(id) ? 'received' : 'cancelled',
      has_result: false,
      expires_at: 0,
    }
  }
  imageBatchDependencies.lease = () => () => undefined
  await i18n.changeLanguage('en')
  useAuthStore
    .getState()
    .auth.setUser({ id: 48, role: 1, username: 'local-pause-fixture' })
  useAuthStore.getState().auth.setBootstrapState('complete')
  renderWorkbench(true)
}
