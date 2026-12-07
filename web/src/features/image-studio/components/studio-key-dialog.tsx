import { ViewIcon, ViewOffSlashIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { formatQuota } from '@/lib/format'

import type { StudioKeyClient } from '../key-api'
import {
  type StudioBillingMode,
  type StudioFunding,
  type StudioKeyDetails,
  StudioFundingError,
  studioFundingMessage,
} from '../lib/studio-funding'

interface StudioKeyDialogProps {
  client: StudioKeyClient
  funding: StudioFunding
  locked: boolean
  onClose: () => void
  onSaved: (funding: StudioFunding) => void
}

// Mounted only while open. Input and validation state disappear on close/logout.
export function StudioKeyDialog(props: StudioKeyDialogProps) {
  const { t } = useTranslation()
  const inputID = useId()
  const [mode, setMode] = useState<StudioBillingMode>(props.funding.mode)
  const [key, setKey] = useState('')
  const [visible, setVisible] = useState(false)
  const [verified, setVerified] = useState<StudioKeyDetails | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const details = props.funding.key ?? verified
  const blocked = busy || props.locked
  const canSave = mode === 'account' || details?.status === 'valid'
  let statusLabel = props.funding.key
    ? 'Saved API Key'
    : 'Verification passed. Save to change billing.'
  if (details && details.status !== 'valid') {
    statusLabel = studioFundingMessage(details.status)
  }
  let expiration = '—'
  if (details?.expires_at === -1) expiration = t('Never expires')
  else if (details && details.expires_at > 0) {
    expiration = new Date(details.expires_at * 1000).toLocaleDateString()
  }
  let saveLabel = removing ? 'Remove and use my account' : 'Save'
  if (busy) saveLabel = 'Processing…'

  const perform = async (action: 'validate' | 'save' | 'remove') => {
    if (busyRef.current || props.locked) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      if (action === 'validate') {
        setVerified(await props.client.validate(key.trim()))
        setVisible(false)
      } else {
        const result =
          action === 'remove'
            ? await props.client.remove(props.funding.revision)
            : await props.client.save(
                mode,
                props.funding.revision,
                mode === 'key' && !props.funding.key ? key.trim() : undefined
              )
        setKey('')
        props.onSaved(result)
        props.onClose()
      }
    } catch (cause) {
      setError(
        cause instanceof StudioFundingError
          ? cause.message
          : studioFundingMessage('')
      )
      if (action === 'validate') setVerified(null)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busyRef.current) props.onClose()
      }}
    >
      <DialogContent className='sm:max-w-md' showCloseButton={!busy}>
        <DialogTitle>
          {t(
            removing ? 'Remove this API Key authorization?' : 'API Key settings'
          )}
        </DialogTitle>
        <DialogDescription>
          {t(
            removing
              ? 'Only your binding is removed. The original API Key will not be deleted or disabled. Image generation will use your own account balance.'
              : 'Choose which account pays for image generation.'
          )}
        </DialogDescription>
        {!removing && (
          <FieldGroup className='gap-5'>
            <Field>
              <FieldLabel>{t('Billing source')}</FieldLabel>
              <ToggleGroup
                value={[mode]}
                onValueChange={(values) => {
                  if (values[0] === 'key' || values[0] === 'account') {
                    setMode(values[0])
                    setError(null)
                  }
                }}
                disabled={blocked}
                variant='outline'
                className='w-full'
              >
                <ToggleGroupItem
                  value='account'
                  className='aria-pressed:border-primary aria-pressed:bg-primary/20 aria-pressed:text-foreground aria-pressed:ring-primary aria-pressed:hover:bg-primary/25 flex-1 aria-pressed:ring-1'
                >
                  {t('My account')}
                </ToggleGroupItem>
                <ToggleGroupItem
                  value='key'
                  className='aria-pressed:border-primary aria-pressed:bg-primary/20 aria-pressed:text-foreground aria-pressed:ring-primary aria-pressed:hover:bg-primary/25 flex-1 aria-pressed:ring-1'
                >
                  API Key
                </ToggleGroupItem>
              </ToggleGroup>
              <FieldDescription>
                {t(
                  mode === 'key'
                    ? 'The API Key owner pays. Your own balance will not be charged.'
                    : 'Use your signed-in account balance. Any saved API Key remains available for later.'
                )}
              </FieldDescription>
            </Field>
            {mode === 'key' && !props.funding.key && (
              <Field data-disabled={blocked}>
                <FieldLabel htmlFor={inputID}>{t('Rike API Key')}</FieldLabel>
                <InputGroup>
                  <InputGroupInput
                    id={inputID}
                    type={visible ? 'text' : 'password'}
                    value={key}
                    maxLength={131}
                    autoComplete='off'
                    spellCheck={false}
                    disabled={blocked}
                    onChange={(event) => {
                      setKey(event.target.value)
                      setVerified(null)
                      setError(null)
                    }}
                    placeholder='sk-…'
                  />
                  <InputGroupAddon align='inline-end'>
                    <Button
                      size='icon'
                      variant='ghost'
                      disabled={blocked}
                      aria-label={t(visible ? 'Hide API Key' : 'Show API Key')}
                      onClick={() => setVisible((value) => !value)}
                    >
                      <HugeiconsIcon
                        icon={visible ? ViewOffSlashIcon : ViewIcon}
                        aria-hidden='true'
                      />
                    </Button>
                  </InputGroupAddon>
                </InputGroup>
                <FieldDescription>
                  {t(
                    'Only API Keys issued by Rike are supported. Verification does not generate images or incur charges.'
                  )}
                </FieldDescription>
                <Button
                  variant='outline'
                  disabled={blocked || !key.trim()}
                  onClick={() => void perform('validate')}
                >
                  {t(busy ? 'Processing…' : 'Verify Key')}
                </Button>
              </Field>
            )}
            {mode === 'key' && details && (
              <div
                className='rounded-xl border p-4 text-sm'
                data-studio-key-details
              >
                <p className='mb-3 font-medium'>{t(statusLabel)}</p>
                <dl className='grid grid-cols-[1fr_auto] gap-x-4 gap-y-3'>
                  <dt className='text-muted-foreground'>API Key</dt>
                  <dd>•••• {details.tail}</dd>
                  <dt className='text-muted-foreground'>
                    {t('Key remaining quota')}
                  </dt>
                  <dd>
                    {details.unlimited
                      ? t('Unlimited')
                      : formatQuota(details.remaining_quota)}
                  </dd>
                  <dt className='text-muted-foreground'>{t('Expires at')}</dt>
                  <dd>{expiration}</dd>
                </dl>
                {props.funding.key && (
                  <div className='mt-4 flex justify-end'>
                    <Button
                      variant='ghost'
                      className='text-destructive'
                      disabled={blocked}
                      onClick={() => setRemoving(true)}
                    >
                      {t('Remove')}
                    </Button>
                  </div>
                )}
              </div>
            )}
            <p className='text-muted-foreground text-xs leading-relaxed'>
              {t(
                'Authorization is saved to your Rike account and remains after signing in again. The browser does not persist the full API Key. Image history stays in this browser.'
              )}
            </p>
          </FieldGroup>
        )}
        {error && (
          <Alert variant='destructive'>
            <AlertDescription>{t(error)}</AlertDescription>
          </Alert>
        )}
        <DialogFooter className='gap-2'>
          <Button
            variant='outline'
            disabled={busy}
            onClick={() => (removing ? setRemoving(false) : props.onClose())}
          >
            {t('Cancel')}
          </Button>
          <Button
            variant={removing ? 'destructive' : 'default'}
            disabled={blocked || (!removing && !canSave)}
            onClick={() => void perform(removing ? 'remove' : 'save')}
          >
            {t(saveLabel)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
