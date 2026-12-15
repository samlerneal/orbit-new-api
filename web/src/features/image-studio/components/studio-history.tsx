import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Delete02Icon,
  Download01Icon,
  Edit02Icon,
  FileViewIcon,
  Refresh01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { toIntlLocale } from '@/i18n/languages'
import { cn } from '@/lib/utils'

import { imageSeriesId } from '../lib/image-edit-context'
import type { ImageHistoryItem } from '../lib/image-history'
import { studioAspects } from '../lib/studio-aspects'
import { StudioIconAction } from './studio-icon-action'

export interface ImageHistoryPanelProps {
  history: ImageHistoryItem[]
  seriesImages?: ImageHistoryItem[]
  historyUrls: Record<string, string>
  onRemove: (id: string) => void
  onSelect: (id: string) => void
  onEdit?: (image: ImageHistoryItem) => void
  onPrompt?: (image: ImageHistoryItem) => void
  onReuse?: (image: ImageHistoryItem) => void
  selectedHistoryId: string | null
  editingDisabled?: boolean
}

function HistoryAlbum(
  props: ImageHistoryPanelProps & { cover: ImageHistoryItem; compact?: boolean }
) {
  const { t, i18n } = useTranslation()
  // The album preview owns its cursor. Main-view selection never changes it.
  const [previewId, setPreviewId] = useState<string | null>(null)
  const album = (props.seriesImages ?? props.history).filter(
    (image) => imageSeriesId(image) === imageSeriesId(props.cover)
  )
  const item = album.find((image) => image.id === previewId) ?? props.cover
  const index = album.findIndex((image) => image.id === item.id)
  const selected = props.selectedHistoryId === props.cover.id
  const preview = (
    <div className='relative min-w-0' data-image-album-preview>
      <button
        type='button'
        className={cn(
          'bg-muted block w-full overflow-hidden rounded-lg',
          props.compact && 'rounded-md'
        )}
        onClick={() => props.onSelect(item.id)}
        aria-pressed={selected}
        aria-label={`${t('View saved image')}: ${item.width} × ${item.height}`}
      >
        <img
          src={props.historyUrls[item.id]}
          alt=''
          width={item.width}
          height={item.height}
          loading='lazy'
          className={cn(
            'w-full object-contain',
            props.compact ? 'h-20 rounded-md' : 'aspect-[3/2]'
          )}
        />
      </button>
      {album.length > 1 &&
        [
          {
            icon: ArrowLeft01Icon,
            label: t('Previous image'),
            offset: -1,
            className: 'left-0',
          },
          {
            icon: ArrowRight01Icon,
            label: t('Next image'),
            offset: 1,
            className: 'right-0',
          },
        ].map((arrow) => (
          <button
            key={arrow.offset}
            type='button'
            className={cn(
              'focus-visible:ring-ring absolute top-1/2 flex size-9 -translate-y-1/2 items-center justify-center rounded-full outline-none focus-visible:ring-2 pointer-coarse:size-11',
              arrow.className
            )}
            aria-label={arrow.label}
            onClick={() =>
              setPreviewId(
                album[(index + arrow.offset + album.length) % album.length]
                  ?.id ?? null
              )
            }
          >
            <span className='bg-background/45 text-foreground/70 hover:bg-background/80 flex size-5 items-center justify-center rounded-full backdrop-blur-sm transition-colors'>
              <HugeiconsIcon icon={arrow.icon} size={13} aria-hidden='true' />
            </span>
          </button>
        ))}
    </div>
  )
  if (props.compact) {
    return (
      <div
        className={cn(
          'rounded-lg border p-1.5',
          selected && 'border-primary bg-primary/10'
        )}
      >
        <Tooltip>
          <TooltipTrigger render={<div />}>{preview}</TooltipTrigger>
          <TooltipContent side='right'>
            {item.width} × {item.height} · PNG ·{' '}
            {new Date(item.createdAt).toLocaleString(
              toIntlLocale(i18n.resolvedLanguage)
            )}
          </TooltipContent>
        </Tooltip>
      </div>
    )
  }
  return (
    <article
      className={cn(
        'bg-background flex min-w-0 flex-col gap-2 rounded-xl border p-2',
        selected && 'border-primary bg-primary/5'
      )}
    >
      {preview}
      <div className='text-muted-foreground flex min-h-12 flex-col justify-center gap-1 text-xs'>
        <p>
          {t(
            studioAspects.find((option) => option.value === item.aspect)
              ?.label ?? 'Image size'
          )}{' '}
          · {item.width} × {item.height} · PNG
        </p>
        <time dateTime={new Date(item.createdAt).toISOString()}>
          {new Date(item.createdAt).toLocaleString(
            toIntlLocale(i18n.resolvedLanguage)
          )}
        </time>
      </div>
      <div
        className='mt-auto flex h-10 shrink-0 items-center justify-end gap-1'
        data-image-history-actions
      >
        <StudioIconAction
          label={t('Edit image')}
          icon={Edit02Icon}
          unavailable={props.editingDisabled || !props.onEdit}
          onClick={() => props.onEdit?.(item)}
        />
        <StudioIconAction
          label={t('View image prompt')}
          icon={FileViewIcon}
          onClick={() => props.onPrompt?.(item)}
        />
        <StudioIconAction
          label={t('Reuse prompt and settings')}
          icon={Refresh01Icon}
          unavailable={props.editingDisabled}
          onClick={() => props.onReuse?.(item)}
        />
        <StudioIconAction
          label={t('Download image')}
          icon={Download01Icon}
          href={props.historyUrls[item.id]}
          unavailable={!props.historyUrls[item.id]}
        />
        <StudioIconAction
          label={t('Delete image')}
          icon={Delete02Icon}
          variant='destructive'
          unavailable={props.editingDisabled}
          onClick={() => props.onRemove(item.id)}
        />
      </div>
    </article>
  )
}

export function ImageHistoryPanel(props: ImageHistoryPanelProps) {
  const { t } = useTranslation()
  return (
    <section aria-label={t('Image history')} className='flex flex-col gap-4'>
      <p className='text-muted-foreground text-xs leading-relaxed'>
        {t(
          'Image history is stored in this browser. Download important images to keep them.'
        )}
      </p>
      {props.history.length === 0 && (
        <p className='text-muted-foreground py-10 text-center text-sm'>
          {t('Your saved images will appear here.')}
        </p>
      )}
      <div
        className='grid grid-cols-1 items-stretch gap-3 @[480px]/image-studio:grid-cols-2 @[1100px]/image-studio:grid-cols-3'
        data-image-history-list
      >
        {props.history.map((cover) => (
          <HistoryAlbum key={imageSeriesId(cover)} {...props} cover={cover} />
        ))}
      </div>
    </section>
  )
}

interface StudioHistorySidebarProps extends ImageHistoryPanelProps {
  onViewAll: () => void
}
export function StudioHistorySidebar(props: StudioHistorySidebarProps) {
  const { t } = useTranslation()
  return (
    <aside
      className='bg-background hidden w-36 shrink-0 flex-col gap-4 overflow-y-auto border-r p-3 @[768px]/image-studio:flex'
      aria-label={t('Image history')}
    >
      <div className='flex flex-col gap-2'>
        {props.history.map((cover) => (
          <HistoryAlbum
            key={imageSeriesId(cover)}
            {...props}
            cover={cover}
            compact
          />
        ))}
      </div>
      <Button variant='outline' size='lg' onClick={props.onViewAll}>
        {t('View all history')}
      </Button>
      <p className='text-muted-foreground text-center text-xs leading-relaxed'>
        {t('Download important images to keep them.')}
      </p>
    </aside>
  )
}
