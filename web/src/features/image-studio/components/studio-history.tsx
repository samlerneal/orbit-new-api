import { Delete02Icon, Download01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { toIntlLocale } from '@/i18n/languages'
import { cn } from '@/lib/utils'

import type { ImageHistoryItem } from '../lib/image-history'
import { studioAspects } from '../lib/studio-aspects'
import { StudioIconAction } from './studio-icon-action'

export interface ImageHistoryPanelProps {
  history: ImageHistoryItem[]
  historyUrls: Record<string, string>
  onRemove: (id: string) => void
  onSelect: (id: string) => void
  selectedHistoryId: string | null
}

export function ImageHistoryPanel(props: ImageHistoryPanelProps) {
  const { t, i18n } = useTranslation()
  return (
    <section aria-label={t('Image history')} className='flex flex-col gap-4'>
      <p className='bg-muted text-muted-foreground rounded-lg p-3 text-xs leading-relaxed'>
        {t(
          'Image history is stored only in this browser’s site data. Clearing site data removes it; it is not shared with other browsers or devices. Download important images to keep them.'
        )}
      </p>
      <p className='text-muted-foreground text-xs'>
        {t(
          'Unclaimed images are privately retained for up to 3 days. Receiving an existing image is not charged again.'
        )}
      </p>
      {props.history.length === 0 && (
        <p className='text-muted-foreground py-10 text-center text-sm'>
          {t('Your saved images will appear here.')}
        </p>
      )}
      <div
        className='grid grid-cols-1 gap-3 @[480px]/image-studio:grid-cols-2 @[1100px]/image-studio:grid-cols-3'
        data-image-history-list
      >
        {props.history.map((item) => (
          <article
            key={item.id}
            className={cn(
              'bg-background flex min-w-0 flex-col gap-2 rounded-xl border p-2',
              props.selectedHistoryId === item.id &&
                'border-primary bg-primary/5'
            )}
          >
            <button
              type='button'
              className='bg-muted overflow-hidden rounded-lg'
              onClick={() => props.onSelect(item.id)}
              aria-pressed={props.selectedHistoryId === item.id}
              aria-label={`${t('View saved image')}: ${item.prompt}`}
            >
              <img
                src={props.historyUrls[item.id]}
                alt={item.prompt}
                width={item.width}
                height={item.height}
                loading='lazy'
                className='aspect-[3/2] w-full object-contain'
              />
            </button>
            <p className='text-sm break-words whitespace-pre-wrap'>
              {item.prompt}
            </p>
            <p className='text-muted-foreground text-xs'>
              {t(
                studioAspects.find((option) => option.value === item.aspect)
                  ?.label ?? 'Image size'
              )}{' '}
              · {item.width} × {item.height} · PNG
            </p>
            <div className='flex flex-wrap items-center justify-between gap-2'>
              <time
                className='text-muted-foreground text-xs'
                dateTime={new Date(item.createdAt).toISOString()}
              >
                {new Date(item.createdAt).toLocaleString(
                  toIntlLocale(i18n.resolvedLanguage)
                )}
              </time>
              <div className='ml-auto flex gap-1'>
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
                  onClick={() => props.onRemove(item.id)}
                />
              </div>
            </div>
          </article>
        ))}
      </div>
    </section>
  )
}

interface StudioHistorySidebarProps extends ImageHistoryPanelProps {
  onViewAll: () => void
}

export function StudioHistorySidebar(props: StudioHistorySidebarProps) {
  const { t, i18n } = useTranslation()
  return (
    <aside
      className='bg-background hidden w-40 shrink-0 flex-col gap-4 overflow-y-auto border-r p-3 @[768px]/image-studio:flex'
      aria-label={t('Image history')}
    >
      <div className='flex flex-col gap-2'>
        {props.history.map((item) => (
          <Tooltip key={item.id}>
            <TooltipTrigger
              render={
                <button
                  type='button'
                  className={cn(
                    'overflow-hidden rounded-lg border p-1.5',
                    props.selectedHistoryId === item.id &&
                      'border-primary bg-primary/10'
                  )}
                  onClick={() => props.onSelect(item.id)}
                  aria-label={`${t('View saved image')}: ${item.prompt}`}
                  aria-pressed={props.selectedHistoryId === item.id}
                />
              }
            >
              <img
                src={props.historyUrls[item.id]}
                alt=''
                width={item.width}
                height={item.height}
                loading='lazy'
                className='bg-muted h-20 w-full rounded-md object-contain'
              />
            </TooltipTrigger>
            <TooltipContent side='right'>
              <span className='break-words'>
                {item.prompt}
                <br />
                {item.width} × {item.height} · PNG ·{' '}
                {new Date(item.createdAt).toLocaleString(
                  toIntlLocale(i18n.resolvedLanguage)
                )}
              </span>
            </TooltipContent>
          </Tooltip>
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
