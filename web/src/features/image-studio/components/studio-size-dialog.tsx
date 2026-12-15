import { FlashIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

import { studioAspects } from '../lib/studio-aspects'
import {
  imageAspectMetadata,
  isSelectableImageAspect,
  type ImageAspect,
} from '../types'

interface StudioSizeDialogProps {
  aspect: ImageAspect
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (aspect: ImageAspect) => void
}

export function StudioSizeDialog(props: StudioSizeDialogProps) {
  const { t } = useTranslation()
  const [pending, setPending] = useState<ImageAspect | 'auto'>(props.aspect)
  const automatic = pending === 'auto'
  const dimensions = automatic ? null : imageAspectMetadata[pending]
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className='max-h-[90dvh] gap-5 overflow-y-auto sm:max-w-sm'>
        <DialogTitle>{t('Set image size')}</DialogTitle>
        <DialogDescription className='sr-only'>
          {t('Choose the canvas for your next image.')}
        </DialogDescription>
        <div className='bg-muted flex items-center justify-between gap-2 rounded-lg p-3 text-xs'>
          <span className='text-muted-foreground'>
            {t('Current resolution')}
          </span>
          <span>{automatic ? t('Determined by the model') : '1K'}</span>
        </div>
        <div
          className='grid grid-cols-3 gap-2 min-[360px]:grid-cols-4'
          aria-label={t('Image size')}
        >
          <button
            type='button'
            aria-pressed={automatic}
            onClick={() => setPending('auto')}
            className={cn(
              'flex min-w-0 flex-col items-center gap-2 rounded-lg border px-0 py-3 text-xs sm:px-1 sm:text-sm',
              automatic && 'border-primary bg-primary/10 text-primary'
            )}
          >
            <span className='grid size-8 place-items-center'>
              <HugeiconsIcon icon={FlashIcon} size={24} aria-hidden='true' />
            </span>
            <span className='max-w-full [overflow-wrap:anywhere]'>
              {t('Automatic')}
            </span>
            <span className='text-muted-foreground text-xs'>auto</span>
          </button>
          {studioAspects.map((option) => (
            <button
              key={option.value}
              type='button'
              aria-pressed={pending === option.value}
              onClick={() => setPending(option.value)}
              className={cn(
                'flex min-w-0 flex-col items-center gap-2 rounded-lg border px-0 py-3 text-xs sm:px-1 sm:text-sm',
                pending === option.value &&
                  'border-primary bg-primary/10 text-primary'
              )}
            >
              <span
                className='grid size-8 place-items-center'
                aria-hidden='true'
              >
                <span
                  className={cn(
                    'rounded-[3px] border border-current',
                    option.shape
                  )}
                />
              </span>
              <span className='max-w-full [overflow-wrap:anywhere]'>
                {t(option.label)}
              </span>
              <span className='text-muted-foreground text-xs'>
                {option.ratio}
              </span>
            </button>
          ))}
        </div>
        <div
          className='bg-muted flex flex-col gap-1 rounded-lg p-3'
          aria-live='polite'
          data-size-result
        >
          <span className='text-muted-foreground text-xs'>{t('Will use')}</span>
          <span>
            {dimensions
              ? `${dimensions.width} × ${dimensions.height}`
              : t('Automatic size')}
          </span>
          {automatic && (
            <p className='text-muted-foreground text-xs leading-relaxed'>
              {t(
                'No fixed dimensions are sent; the model chooses the image size. This option is not available yet.'
              )}
            </p>
          )}
        </div>
        <div className='grid grid-cols-2 gap-3'>
          <Button
            variant='outline'
            size='lg'
            onClick={() => props.onOpenChange(false)}
          >
            {t('Cancel')}
          </Button>
          <Button
            size='lg'
            disabled={!isSelectableImageAspect(pending)}
            onClick={() => {
              if (!isSelectableImageAspect(pending)) return
              props.onConfirm(pending)
              props.onOpenChange(false)
            }}
          >
            {t('Confirm')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
