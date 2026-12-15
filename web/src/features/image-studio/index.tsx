import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import { useAuthStore } from '@/stores/auth-store'

import { generateImage } from './api'
import { ImageStudioWorkbench } from './components/image-studio-workbench'
import { StudioKeyDialog } from './components/studio-key-dialog'
import { useStudioFunding } from './hooks/use-studio-funding'
import { studioKeyClient } from './key-api'
import {
  canUseStudioFunding,
  StudioFundingError,
  studioFundingMessage,
} from './lib/studio-funding'

type ImageStudioProps = {
  embedded?: boolean
}

export function ImageStudio(props: ImageStudioProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const settings = useStudioFunding()
  const { funding, owner } = settings
  const usable = canUseStudioFunding(funding)
  let label = t(
    'Billing settings could not be verified. No image request was sent.'
  )
  if (settings.loading) label = t('Loading billing settings…')
  else if (funding?.mode === 'account') label = t('Billing: My account')
  else if (funding?.mode === 'key') {
    label = usable
      ? `${t('Billing: API Key')} · …${funding.key?.tail}`
      : t('Current API Key unavailable · Generation paused')
  }
  return (
    <ImageStudioWorkbench
      key={owner ?? 'anonymous'}
      embedded={props.embedded}
      recoverable
      requestImage={(prompt, aspect, signal, reference, context, model) => {
        if (
          !usable ||
          !funding ||
          owner === null ||
          useAuthStore.getState().auth.user?.id !== owner
        ) {
          return Promise.reject(
            new StudioFundingError(studioFundingMessage(''))
          )
        }
        return generateImage(
          prompt,
          aspect,
          signal,
          funding.revision,
          reference,
          context,
          model
        )
      }}
      funding={{
        revision: funding?.revision,
        canGenerate: usable && !settings.loading && !open,
        label,
        onOpen: () => {
          settings.refresh()
          setOpen(true)
        },
        dialog: (locked) => {
          if (!open) return null
          if (funding && owner !== null) {
            return (
              <StudioKeyDialog
                key={`${owner}:${funding.revision}`}
                client={studioKeyClient}
                funding={funding}
                locked={locked}
                onClose={() => setOpen(false)}
                onSaved={(value) => settings.update(value, owner)}
              />
            )
          }
          return (
            <Dialog open onOpenChange={setOpen}>
              <DialogContent>
                <DialogTitle>{t('API Key settings')}</DialogTitle>
                <DialogDescription>
                  {t(
                    settings.loading
                      ? 'Loading billing settings…'
                      : (settings.error ?? studioFundingMessage(''))
                  )}
                </DialogDescription>
                {!settings.loading && (
                  <Button onClick={settings.refresh}>
                    {t('Reload settings')}
                  </Button>
                )}
              </DialogContent>
            </Dialog>
          )
        },
      }}
    />
  )
}
