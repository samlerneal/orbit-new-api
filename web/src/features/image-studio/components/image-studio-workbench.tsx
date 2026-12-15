import {
  Add01Icon,
  ArrowLeft01Icon,
  ArrowUp01Icon,
  Attachment01Icon,
  Bookmark01Icon,
  Clock01Icon,
  Cancel01Icon,
  Delete02Icon,
  Download01Icon,
  Edit02Icon,
  FileViewIcon,
  Image01Icon,
  Key01Icon,
  Refresh01Icon,
  PauseIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  DEFAULT_IMAGE_MODEL,
  LEGACY_IMAGE_MODEL,
  studioImageModels,
  isStudioImageModel,
  type StudioImageModel,
} from '@/lib/image-studio-models'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'

import {
  useImageGeneration,
  type ImageGenerationRequest,
} from '../hooks/use-image-generation'
import { useImageHistory } from '../hooks/use-image-history'
import { useReferenceImage } from '../hooks/use-reference-image'
import { imageSeriesCovers, imageSeriesId } from '../lib/image-edit-context'
import type { ImageHistoryItem } from '../lib/image-history'
import {
  normalizeImageReferences,
  referenceImageFiles,
} from '../lib/image-references'
import { studioAspects } from '../lib/studio-aspects'
import { MAX_IMAGE_BATCH_COUNT, type ImageAspect } from '../types'
import { ImageHistoryPanel, StudioHistorySidebar } from './studio-history'
import { StudioIconAction } from './studio-icon-action'
import { StudioSizeDialog } from './studio-size-dialog'

export { ImageHistoryPanel } from './studio-history'

interface ImageStudioWorkbenchProps {
  embedded?: boolean
  recoverable?: boolean
  requestImage: ImageGenerationRequest
  funding?: {
    revision?: string
    canGenerate: boolean
    label: string
    onOpen: () => void
    dialog: (generating: boolean) => ReactNode
  }
}

function useHistoryObjectUrls(history: ImageHistoryItem[]) {
  const [urls, setUrls] = useState<Record<string, string>>({})
  useEffect(() => {
    const nextUrls = Object.fromEntries(
      history.map((item) => [item.id, URL.createObjectURL(item.blob)])
    )
    setUrls(nextUrls)
    return () =>
      Object.values(nextUrls).forEach((url) => URL.revokeObjectURL(url))
  }, [history])
  return urls
}

interface ImageHistoryUrlScopeProps {
  children: (historyUrls: Record<string, string>) => ReactNode
  history: ImageHistoryItem[]
}

export function ImageHistoryUrlScope(props: ImageHistoryUrlScopeProps) {
  return props.children(useHistoryObjectUrls(props.history))
}

export function ImageStudioWorkbench(props: ImageStudioWorkbenchProps) {
  const { t } = useTranslation()
  const promptId = useId()
  const promptErrorId = useId()
  const quantityId = useId()
  const quantityErrorId = useId()
  const [quantity, setQuantity] = useState('1')
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null)
  const [activeSeriesId, setActiveSeriesId] = useState<string | null>(null)
  const viewRevision = useRef(0)
  const generationViewRevision = useRef(0)
  const promptInput = useRef<HTMLTextAreaElement>(null)
  const [prompt, setPrompt] = useState('')
  const [submittedPrompt, setSubmittedPrompt] = useState('')
  const [model, setModel] = useState<StudioImageModel>(DEFAULT_IMAGE_MODEL)
  const [aspect, setAspect] = useState<ImageAspect>('square')
  const [sizeOpen, setSizeOpen] = useState(false)
  const [bookmarkOpen, setBookmarkOpen] = useState(false)
  const [promptOpen, setPromptOpen] = useState(false)
  const [promptPreview, setPromptPreview] = useState('')
  const restoredPause = useRef(false)
  const draftEdited = useRef(false)
  const [draftRevision, setDraftRevision] = useState(0)
  const [galleryOpen, setGalleryOpen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [selectedHistoryId, setSelectedHistoryId] = useState<string | null>(
    null
  )
  const authOwnerId = useAuthStore((state) => state.auth.user?.id ?? null)
  const authReady = useAuthStore(
    (state) => state.auth.bootstrapState === 'complete'
  )
  const attachmentInput = useRef<HTMLInputElement>(null)
  const referenceImage = useReferenceImage(authReady ? authOwnerId : null)
  const { clear: clearReferences, restore: restoreReferences } = referenceImage
  const generationOwnerRef = useRef<number | null>(null)
  const invalidateCurrentImageRef = useRef<() => void>(() => undefined)
  const [currentImageOwnerId, setCurrentImageOwnerId] = useState<number | null>(
    null
  )
  const { addGeneratedImage, history, removeHistoryItem, saveWarning } =
    useImageHistory()
  const historyUrls = useHistoryObjectUrls(history)
  const handleGeneratedImage = useCallback(
    async (
      image: Parameters<typeof addGeneratedImage>[0],
      generatedPrompt: string
    ) => {
      const owner = props.recoverable ? authOwnerId : generationOwnerRef.current
      const auth = useAuthStore.getState().auth
      if (
        owner === null ||
        auth.bootstrapState !== 'complete' ||
        auth.user?.id !== owner
      ) {
        invalidateCurrentImageRef.current()
        return false
      }
      setCurrentImageOwnerId(owner)
      if (viewRevision.current === generationViewRevision.current) {
        setSelectedHistoryId(null)
        setSelectedBatchId(null)
        setActiveSeriesId(image.lineage?.seriesId ?? null)
      }
      return addGeneratedImage(image, generatedPrompt)
    },
    [addGeneratedImage, props.recoverable, authOwnerId]
  )
  const {
    state,
    generate,
    invalidateCurrentImage,
    removeImage,
    stopWaiting,
    pause,
    resume,
    updateDraft,
  } = useImageGeneration(
    props.requestImage,
    handleGeneratedImage,
    props.recoverable
      ? {
          ownerId: authReady ? authOwnerId : null,
          fundingRevision: props.funding?.revision ?? '0',
        }
      : undefined
  )
  invalidateCurrentImageRef.current = invalidateCurrentImage

  useEffect(() => {
    if (state.status === 'idle') return
    if (
      authReady &&
      authOwnerId !== null &&
      (props.recoverable || generationOwnerRef.current === authOwnerId)
    ) {
      return
    }
    invalidateCurrentImage()
    setCurrentImageOwnerId(null)
  }, [
    authOwnerId,
    authReady,
    currentImageOwnerId,
    invalidateCurrentImage,
    state.status,
    props.recoverable,
  ])

  const selected = history.find((item) => item.id === selectedHistoryId)
  const currentVisible =
    authReady &&
    authOwnerId !== null &&
    (props.recoverable
      ? state.ownerId === authOwnerId
      : currentImageOwnerId === authOwnerId)
  const batchImages = currentVisible ? state.images : []
  const currentImage =
    batchImages.find((image) => image.generationId === selectedBatchId) ??
    batchImages.at(-1)
  const displayedUrl = selected
    ? historyUrls[selected.id]
    : currentImage?.imageUrl
  const metadata = selected ?? currentImage
  const displayedRecord =
    selected ??
    history.find((item) => item.generationId === currentImage?.generationId)
  const displayedPrompt = displayedRecord?.prompt ?? submittedPrompt
  const seriesId = selected
    ? imageSeriesId(selected)
    : (currentImage?.lineage?.seriesId ?? activeSeriesId)
  const versions = [
    ...history
      .filter((item) => imageSeriesId(item) === seriesId)
      .reverse()
      .map((item) => ({
        id: item.id,
        generationId: item.generationId,
        url: historyUrls[item.id],
        saved: true,
      })),
    ...batchImages
      .filter(
        (image) =>
          image.lineage?.seriesId === seriesId &&
          !history.some((item) => item.generationId === image.generationId)
      )
      .map((image) => ({
        id: image.generationId,
        generationId: image.generationId,
        url: image.imageUrl,
        saved: false,
      })),
  ]
  const isGenerating = state.status === 'generating'
  const promptLength = [...prompt.trim()].length
  const promptValid = promptLength > 0 && promptLength <= 4000
  const count = Number(quantity)
  const quantityValid =
    /^\d+$/.test(quantity) &&
    Number.isInteger(count) &&
    count >= 1 &&
    count <= MAX_IMAGE_BATCH_COUNT
  const ratio =
    studioAspects.find((option) => option.value === aspect)?.ratio ?? '1:1'

  useEffect(() => {
    if (state.status !== 'paused') {
      restoredPause.current = false
      if (state.status === 'generating') {
        setPrompt('')
        clearReferences()
      }
      return
    }
    if (!state.draft || restoredPause.current) return
    restoredPause.current = true
    draftEdited.current = false
    setPrompt(state.draft.prompt)
    setSubmittedPrompt(state.draft.prompt)
    setModel(state.draft.model)
    setAspect(state.draft.aspect)
    setQuantity(state.draft.quantity ?? String(state.draft.total))
    restoreReferences(
      referenceImageFiles(state.draft.reference),
      state.draft.source
    )
  }, [state.status, state.draft, restoreReferences, clearReferences])

  useEffect(() => {
    if (
      state.status !== 'paused' ||
      !draftEdited.current ||
      referenceImage.pending
    ) {
      return
    }
    draftEdited.current = false
    void updateDraft?.({
      model,
      prompt,
      aspect,
      total: Number.isFinite(count) ? count : 0,
      quantity,
      reference: normalizeImageReferences(
        referenceImage.references.map((image) => image.file)
      ),
      source: referenceImage.references[0]?.source,
    })
  }, [
    draftRevision,
    model,
    prompt,
    aspect,
    count,
    quantity,
    state.status,
    referenceImage.pending,
    referenceImage.references,
    updateDraft,
  ])

  const markDraftEdited = () => {
    draftEdited.current = true
    setDraftRevision((revision) => revision + 1)
  }
  const editHistory = async (image: ImageHistoryItem) => {
    if (await referenceImage.selectVersion(image)) {
      markDraftEdited()
      setModel(
        isStudioImageModel(image.model) ? image.model : LEGACY_IMAGE_MODEL
      )
      setAspect(image.aspect === 'xiaohongshu' ? 'portrait' : image.aspect)
      setGalleryOpen(false)
      promptInput.current?.focus()
    }
  }
  const reuseHistory = (image: ImageHistoryItem) => {
    markDraftEdited()
    referenceImage.clear()
    setPrompt(image.prompt)
    setModel(isStudioImageModel(image.model) ? image.model : LEGACY_IMAGE_MODEL)
    setAspect(image.aspect === 'xiaohongshu' ? 'portrait' : image.aspect)
    setGalleryOpen(false)
  }

  const selectHistory = (id: string) => {
    viewRevision.current += 1
    setSelectedHistoryId(id)
    setGalleryOpen(false)
  }
  const startNew = () => {
    if (isGenerating || state.status === 'paused') return
    setSelectedHistoryId(null)
    setActiveSeriesId(null)
    setGalleryOpen(false)
    setPrompt('')
    referenceImage.clear()
    setSubmittedPrompt('')
    invalidateCurrentImage()
    setCurrentImageOwnerId(null)
  }
  const startGeneration = async () => {
    if (
      state.settling ||
      !promptValid ||
      !quantityValid ||
      referenceImage.pending ||
      !!referenceImage.error ||
      isGenerating ||
      !authReady ||
      authOwnerId === null ||
      props.funding?.canGenerate === false
    ) {
      return
    }
    if (state.status === 'paused') {
      setSubmittedPrompt(prompt)
      generationViewRevision.current = ++viewRevision.current
      await resume?.()
      return
    }
    generationOwnerRef.current = authOwnerId
    setCurrentImageOwnerId(null)
    setSelectedBatchId(null)
    const source = referenceImage.references[0]?.source
    setSelectedHistoryId(source?.parentId ?? null)
    setActiveSeriesId(source?.seriesId ?? null)
    generationViewRevision.current = ++viewRevision.current
    setGalleryOpen(false)
    setSubmittedPrompt(prompt)
    const references = referenceImage.references.map((image) => image.file)
    setPrompt('')
    referenceImage.clear()
    await generate(
      prompt,
      aspect,
      references.length ? references : undefined,
      count,
      source,
      model
    )
  }
  const historyProps = {
    history: imageSeriesCovers(history),
    seriesImages: history,
    historyUrls,
    onEdit: editHistory,
    onPrompt: (image: ImageHistoryItem) => {
      setPromptPreview(image.prompt)
      setPromptOpen(true)
    },
    onReuse: reuseHistory,
    editingDisabled: isGenerating || referenceImage.pending,
    onRemove: setDeleteId,
    onSelect: selectHistory,
    selectedHistoryId:
      imageSeriesCovers(history).find(
        (item) => imageSeriesId(item) === seriesId
      )?.id ?? null,
  }

  return (
    <TooltipProvider delay={250}>
      <main
        className={cn(
          '@container/image-studio bg-background text-foreground flex min-h-0 flex-col',
          props.embedded
            ? 'h-full'
            : 'h-[calc(100svh-7rem)] md:h-[calc(100svh-5rem)]'
        )}
        data-image-studio-page
      >
        <header className='flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-3 py-3 sm:px-5'>
          <h1 className='text-base font-medium'>
            {t('Image studio workspace')}
          </h1>
          <div className='ml-auto flex items-center gap-2'>
            <StudioIconAction
              label={t('Bookmark this page')}
              icon={Bookmark01Icon}
              onClick={() => setBookmarkOpen(true)}
            />
            <span className='hidden @[768px]/image-studio:inline-flex'>
              <StudioIconAction
                label={t('Image history')}
                icon={Clock01Icon}
                pressed={sidebarOpen}
                onClick={() => setSidebarOpen((open) => !open)}
              />
            </span>
            <span className='inline-flex @[768px]/image-studio:hidden'>
              <StudioIconAction
                label={t('Image history')}
                icon={Clock01Icon}
                pressed={galleryOpen}
                onClick={() => setGalleryOpen((open) => !open)}
              />
            </span>
            <StudioIconAction
              label={t('New creation')}
              icon={Add01Icon}
              unavailable={isGenerating || state.status === 'paused'}
              onClick={startNew}
            />
            <StudioIconAction
              label={t('API Key settings')}
              icon={Key01Icon}
              unavailable={isGenerating || !props.funding}
              onClick={props.funding?.onOpen}
            />
          </div>
        </header>
        <div className='flex min-h-0 flex-1' data-image-studio-layout>
          {sidebarOpen && (
            <StudioHistorySidebar
              {...historyProps}
              onViewAll={() => setGalleryOpen(true)}
            />
          )}
          <div className='flex min-h-0 min-w-0 flex-1 flex-col'>
            <section
              className='bg-muted/25 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3 sm:p-5'
              data-image-studio-stage
              aria-label={t('Generation result')}
            >
              {galleryOpen ? (
                <>
                  <div className='flex items-center justify-between gap-3'>
                    <h2 className='text-muted-foreground text-sm'>
                      {t('Image history')}
                    </h2>
                    <StudioIconAction
                      label={t('Back to preview')}
                      icon={ArrowLeft01Icon}
                      onClick={() => setGalleryOpen(false)}
                    />
                  </div>
                  <ImageHistoryPanel {...historyProps} />
                </>
              ) : (
                <>
                  {isGenerating ? (
                    <div
                      className='text-muted-foreground flex flex-1 flex-col items-center justify-center gap-3 py-4'
                      role='status'
                    >
                      <span className='border-primary size-10 animate-spin rounded-full border-2 border-t-transparent' />
                      <p>
                        {state.total === 1
                          ? t('Generating image')
                          : t('Generating image {{current}} of {{total}}', {
                              current: Math.min(
                                (state.completed ?? state.images.length) + 1,
                                state.total
                              ),
                              total: state.total,
                            })}
                      </p>
                    </div>
                  ) : null}
                  {!isGenerating &&
                  state.status !== 'paused' &&
                  displayedUrl &&
                  metadata ? (
                    <div
                      className='flex min-h-48 w-full flex-1 flex-col items-center gap-3'
                      data-image-studio-result
                    >
                      <div
                        className='relative min-h-32 w-full flex-1'
                        data-image-studio-hero
                      >
                        <img
                          src={displayedUrl}
                          width={metadata.width}
                          height={metadata.height}
                          alt={t('Generated image')}
                          className='absolute inset-0 size-full rounded-xl object-contain'
                        />
                      </div>
                      <p className='text-muted-foreground text-xs'>
                        {metadata.width} × {metadata.height} · PNG
                      </p>
                      <div
                        className='flex shrink-0 gap-2'
                        data-image-studio-actions
                      >
                        <StudioIconAction
                          label={t('Edit image')}
                          icon={Edit02Icon}
                          unavailable={
                            isGenerating ||
                            referenceImage.pending ||
                            authOwnerId === null
                          }
                          onClick={async () => {
                            if (authOwnerId === null) return
                            const image =
                              displayedRecord ??
                              (currentImage
                                ? {
                                    ...currentImage,
                                    id: `image-${currentImage.generationId}`,
                                    ownerId: authOwnerId,
                                    prompt: displayedPrompt,
                                  }
                                : undefined)
                            if (
                              image &&
                              (await referenceImage.selectVersion(image))
                            ) {
                              markDraftEdited()
                              setModel(
                                isStudioImageModel(image.model)
                                  ? image.model
                                  : LEGACY_IMAGE_MODEL
                              )
                              // The retired 3:4 preset remains readable history,
                              // but a new edit uses an available output preset.
                              setAspect(
                                image.aspect === 'xiaohongshu'
                                  ? 'portrait'
                                  : image.aspect
                              )
                              promptInput.current?.focus()
                            }
                          }}
                        />
                        <StudioIconAction
                          label={t('View image prompt')}
                          icon={FileViewIcon}
                          onClick={() => {
                            setPromptPreview(displayedPrompt)
                            setPromptOpen(true)
                          }}
                        />
                        <StudioIconAction
                          label={t('Reuse prompt and settings')}
                          icon={Refresh01Icon}
                          unavailable={isGenerating}
                          onClick={() => {
                            markDraftEdited()
                            referenceImage.clear()
                            setPrompt(displayedPrompt)
                            setModel(
                              isStudioImageModel(metadata.model)
                                ? metadata.model
                                : LEGACY_IMAGE_MODEL
                            )
                            setAspect(
                              metadata.aspect === 'xiaohongshu'
                                ? 'portrait'
                                : metadata.aspect
                            )
                          }}
                        />
                        <StudioIconAction
                          label={t('Download image')}
                          icon={Download01Icon}
                          href={displayedUrl}
                        />
                        <StudioIconAction
                          label={t('Delete image')}
                          icon={Delete02Icon}
                          variant='destructive'
                          unavailable={isGenerating}
                          onClick={() => {
                            if (displayedRecord) setDeleteId(displayedRecord.id)
                            else startNew()
                          }}
                        />
                      </div>
                    </div>
                  ) : null}
                  {state.status === 'error' ? (
                    <div
                      className='text-muted-foreground m-auto flex max-w-sm flex-col gap-3 py-12 text-center'
                      role='alert'
                    >
                      <p>{t(state.error)}</p>
                      {state.diagnostic && (
                        <div className='flex min-w-0 flex-col gap-1 text-xs break-all select-text'>
                          <p>
                            {t('Error')}: {state.diagnostic.code}
                          </p>
                          {state.diagnostic.httpStatus && (
                            <p>HTTP {state.diagnostic.httpStatus}</p>
                          )}
                          {state.diagnostic.errorName && (
                            <p>{state.diagnostic.errorName}</p>
                          )}
                          {state.diagnostic.requestId && (
                            <p>
                              {t('Request ID')}: {state.diagnostic.requestId}
                            </p>
                          )}
                        </div>
                      )}
                      {state.total > 1 && (
                        <p>
                          {t(
                            'Batch stopped: {{completed}} of {{total}} images completed. No further requests will be sent.',
                            {
                              completed: state.images.length,
                              total: state.total,
                            }
                          )}
                        </p>
                      )}
                    </div>
                  ) : null}
                  {state.status === 'paused' && (
                    <div
                      className='text-muted-foreground m-auto flex max-w-md flex-col items-center gap-3 py-6 text-center'
                      role='status'
                    >
                      <p>
                        {state.pauseReason === 'interrupted'
                          ? t('Previous image generation was interrupted')
                          : t('Paused')}
                      </p>
                      <p>
                        {t('Generated {{completed}} of {{total}} images.', {
                          completed: state.completed ?? state.images.length,
                          total: state.total,
                        })}
                      </p>
                      {state.pauseReason === 'interrupted' && (
                        <p>{t('Resume to continue')}</p>
                      )}
                      {state.pauseReason !== 'interrupted' &&
                        state.restored && (
                          <p>
                            {t(
                              'Your previous edits are restored. You can continue generating.'
                            )}
                          </p>
                        )}
                      {state.error && (
                        <p role='alert' className='text-destructive text-xs'>
                          {t(state.error)}
                        </p>
                      )}
                    </div>
                  )}
                  {!isGenerating &&
                  !displayedUrl &&
                  state.status !== 'error' &&
                  state.status !== 'paused' ? (
                    <div className='text-muted-foreground flex flex-1 flex-col items-center justify-center gap-4 py-12'>
                      <HugeiconsIcon
                        icon={Image01Icon}
                        size={44}
                        strokeWidth={1.4}
                        aria-hidden='true'
                      />
                      <p className='text-center text-sm'>
                        {t('Enter a prompt to create your next image.')}
                      </p>
                    </div>
                  ) : null}
                </>
              )}
            </section>
            {!galleryOpen &&
              (versions.length > 1 ||
                ((isGenerating || state.status === 'paused') &&
                  versions.length > 0)) && (
                <div
                  className='mx-3 mb-3 flex shrink-0 gap-2 overflow-x-auto py-1 sm:mx-5'
                  aria-label={t('Batch images')}
                  data-image-studio-filmstrip
                >
                  {versions.map((image, index) => (
                    <Button
                      key={image.id}
                      variant='outline'
                      className='aria-pressed:border-primary aria-pressed:bg-primary/10 size-16 shrink-0 p-1 sm:size-20'
                      aria-label={t('View image version {{number}}', {
                        number: index + 1,
                      })}
                      aria-pressed={
                        selected
                          ? selected.id === image.id
                          : currentImage?.generationId === image.generationId
                      }
                      onClick={() => {
                        viewRevision.current += 1
                        if (image.saved) setSelectedHistoryId(image.id)
                        else {
                          setSelectedHistoryId(null)
                          setSelectedBatchId(image.generationId ?? null)
                        }
                      }}
                    >
                      <img
                        src={image.url}
                        alt=''
                        className='size-full rounded object-contain'
                      />
                    </Button>
                  ))}
                </div>
              )}
            {!galleryOpen && (
              <section
                className='bg-background focus-within:border-primary/50 mx-3 mb-3 shrink-0 rounded-2xl border p-3 shadow-sm sm:mx-5 sm:mb-5'
                aria-label={t('Image composer')}
                data-image-studio-composer
              >
                {saveWarning && (
                  <p className='text-destructive mb-2 text-xs' role='status'>
                    {t('This image was not saved to history.')}
                  </p>
                )}
                {referenceImage.references.length > 0 && (
                  <div className='mb-2 flex flex-wrap gap-2 sm:gap-3'>
                    {referenceImage.references.map((image, index) => (
                      <div
                        key={image.url}
                        className='relative size-16 sm:size-20'
                      >
                        <img
                          src={image.url}
                          alt={t('Reference image')}
                          className='bg-muted size-full rounded-lg border object-contain'
                        />
                        <StudioIconAction
                          label={t('Remove image')}
                          accessibleLabel={
                            image.source
                              ? t('Remove editing base image')
                              : t('Remove reference image {{number}}', {
                                  number: index + 1,
                                })
                          }
                          icon={Cancel01Icon}
                          className='bg-background absolute top-0 right-0 size-6 shadow-sm pointer-coarse:size-8'
                          unavailable={isGenerating}
                          onClick={() => {
                            markDraftEdited()
                            referenceImage.remove(image.url)
                          }}
                        />
                      </div>
                    ))}
                  </div>
                )}
                {referenceImage.pending && (
                  <p
                    role='status'
                    className='text-muted-foreground mb-2 text-xs'
                  >
                    {t('Checking image…')}
                  </p>
                )}
                {referenceImage.error && (
                  <div className='mb-2 flex items-center gap-2'>
                    <p role='alert' className='text-destructive text-xs'>
                      {t(referenceImage.error)}
                    </p>
                    <StudioIconAction
                      label={t('Close')}
                      icon={Cancel01Icon}
                      onClick={referenceImage.dismissError}
                    />
                  </div>
                )}
                <div className='relative' data-image-studio-prompt-field>
                  <label htmlFor={promptId} className='sr-only'>
                    {t('Image prompt')}
                  </label>
                  <textarea
                    ref={promptInput}
                    id={promptId}
                    value={prompt}
                    disabled={isGenerating}
                    onChange={(event) => {
                      markDraftEdited()
                      setPrompt(event.target.value)
                    }}
                    rows={3}
                    className='placeholder:text-muted-foreground block max-h-40 min-h-20 w-full resize-y rounded-lg border-0 bg-transparent pb-6 text-base shadow-none outline-none focus:ring-0 focus-visible:outline-none sm:text-sm'
                    placeholder={
                      referenceImage.references.length > 0
                        ? t('Describe how you want to change this image')
                        : t('Describe a scene, subject, style, or mood')
                    }
                    aria-invalid={promptLength > 4000}
                    aria-describedby={
                      promptLength > 4000 ? promptErrorId : undefined
                    }
                  />
                  <span
                    className={cn(
                      'text-muted-foreground pointer-events-none absolute right-2 bottom-1 text-xs',
                      promptLength > 4000 && 'text-destructive'
                    )}
                    data-image-studio-counter
                  >
                    {promptLength} / 4000
                  </span>
                </div>
                {promptLength > 4000 && (
                  <p
                    id={promptErrorId}
                    className='text-destructive text-xs'
                    role='alert'
                  >
                    {t('Prompt must be 1 to 4,000 characters.')}
                  </p>
                )}
                <div
                  className='mt-2 flex min-w-0 flex-wrap items-center gap-1 sm:gap-2'
                  data-image-studio-config
                >
                  <NativeSelect
                    aria-label={t('Model')}
                    value={model}
                    onChange={(event) => {
                      const next = event.currentTarget.value
                      if (isStudioImageModel(next) && next !== model) {
                        markDraftEdited()
                        setModel(next)
                      }
                    }}
                    disabled={isGenerating}
                    className='max-w-full min-w-0 basis-full sm:max-w-72 sm:min-w-52 sm:flex-1 [&>select]:h-9 [&>select]:rounded-full [&>select]:text-xs sm:[&>select]:text-sm pointer-coarse:[&>select]:h-11'
                  >
                    {studioImageModels.map((entry) => {
                      let label: string = entry.label
                      if (entry.mode === 'precision') {
                        label = t('{{model}} (Precision)', {
                          model: entry.label,
                        })
                      } else if (entry.mode === 'fast') {
                        label = t('{{model}} (Fast)', { model: entry.label })
                      }
                      return (
                        <NativeSelectOption key={entry.id} value={entry.id}>
                          {label}
                        </NativeSelectOption>
                      )
                    })}
                  </NativeSelect>
                  <Button
                    variant='outline'
                    size='lg'
                    className='border-input rounded-full text-xs sm:text-sm pointer-coarse:h-11'
                    aria-haspopup='dialog'
                    aria-label={`${t('Image size')}: ${ratio}`}
                    disabled={isGenerating}
                    onClick={() => setSizeOpen(true)}
                  >
                    <span className='text-muted-foreground'>{t('Size')}</span>
                    <span>{ratio}</span>
                  </Button>
                  <InputGroup className='h-9 w-24 rounded-full pointer-coarse:h-11'>
                    <InputGroupAddon className='text-xs sm:text-sm'>
                      <label htmlFor={quantityId}>{t('Quantity')}</label>
                    </InputGroupAddon>
                    <InputGroupInput
                      id={quantityId}
                      type='text'
                      inputMode='numeric'
                      pattern='[0-9]*'
                      value={quantity}
                      disabled={isGenerating}
                      onChange={(event) => {
                        markDraftEdited()
                        setQuantity(event.target.value)
                      }}
                      aria-invalid={!quantityValid}
                      aria-describedby={
                        !quantityValid ? quantityErrorId : undefined
                      }
                      className='min-w-0 px-2 text-center text-xs sm:text-sm'
                    />
                  </InputGroup>
                  <span className='ml-auto inline-flex items-center gap-1 sm:gap-2'>
                    <input
                      ref={attachmentInput}
                      type='file'
                      multiple
                      accept='image/png,image/jpeg,image/webp'
                      aria-label={t('Reference image file')}
                      hidden
                      disabled={isGenerating || referenceImage.pending}
                      onChange={(event) => {
                        const files = [...(event.target.files ?? [])]
                        event.target.value = ''
                        if (files.length && !isGenerating) {
                          void referenceImage.select(files).then((selected) => {
                            if (selected) markDraftEdited()
                          })
                        }
                      }}
                    />
                    <StudioIconAction
                      label={t('Add image')}
                      icon={Attachment01Icon}
                      unavailable={
                        isGenerating ||
                        referenceImage.pending ||
                        !authReady ||
                        authOwnerId === null
                      }
                      onClick={() => attachmentInput.current?.click()}
                    />
                    {isGenerating ? (
                      <StudioIconAction
                        label={
                          props.recoverable
                            ? t('Pause batch')
                            : t('Stop waiting')
                        }
                        icon={PauseIcon}
                        onClick={props.recoverable ? pause : stopWaiting}
                      />
                    ) : (
                      <StudioIconAction
                        label={
                          state.status === 'paused'
                            ? t('Continue')
                            : t('Generate image')
                        }
                        icon={ArrowUp01Icon}
                        variant='default'
                        unavailable={
                          state.settling ||
                          !promptValid ||
                          !quantityValid ||
                          referenceImage.pending ||
                          !!referenceImage.error ||
                          !authReady ||
                          authOwnerId === null ||
                          props.funding?.canGenerate === false
                        }
                        onClick={startGeneration}
                      />
                    )}
                  </span>
                </div>
                {!quantityValid && (
                  <p
                    id={quantityErrorId}
                    role='alert'
                    className='text-destructive mt-2 text-xs'
                  >
                    {t('Enter a whole number from 1 to {{max}}.', {
                      max: MAX_IMAGE_BATCH_COUNT,
                    })}
                  </p>
                )}
              </section>
            )}
          </div>
        </div>
      </main>
      {props.funding?.dialog(isGenerating)}
      <Dialog open={promptOpen} onOpenChange={setPromptOpen}>
        <DialogContent>
          <DialogTitle>{t('View image prompt')}</DialogTitle>
          <DialogDescription className='max-h-[60svh] overflow-y-auto break-words whitespace-pre-wrap'>
            {promptPreview}
          </DialogDescription>
        </DialogContent>
      </Dialog>
      {sizeOpen && (
        <StudioSizeDialog
          aspect={aspect}
          open={sizeOpen}
          onOpenChange={setSizeOpen}
          onConfirm={(value) => {
            if (value !== aspect) markDraftEdited()
            setAspect(value)
          }}
        />
      )}
      <Dialog open={bookmarkOpen} onOpenChange={setBookmarkOpen}>
        <DialogContent>
          <DialogTitle>{t('Bookmark this page')}</DialogTitle>
          <DialogDescription>
            {t(
              'Use Command+D on Mac or Ctrl+D on Windows. On mobile, choose Add Bookmark from your browser menu.'
            )}
          </DialogDescription>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={deleteId !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteId(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('Delete this image?')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                'This removes the image from this browser’s history. Download it first if you want to keep it.'
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('Cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!deleteId) return
                const deletedRecord = history.find(
                  (item) => item.id === deleteId
                )
                if (deletedRecord?.generationId) {
                  removeImage(deletedRecord.generationId)
                }
                if (displayedRecord?.id === deleteId) {
                  setSelectedHistoryId(null)
                }
                void removeHistoryItem(deleteId)
                setDeleteId(null)
              }}
            >
              {t('Delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  )
}
