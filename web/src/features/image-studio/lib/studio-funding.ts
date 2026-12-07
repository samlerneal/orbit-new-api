export type StudioBillingMode = 'account' | 'key'

export interface StudioKeyDetails {
  tail: string
  status: string
  remaining_quota: number
  unlimited: boolean
  expires_at: number
}

export interface StudioFunding {
  mode: StudioBillingMode
  revision: string
  key: StudioKeyDetails | null
}

const fundingMessages: Record<string, string> = {
  IMAGE_STUDIO_KEY_INVALID:
    'This API Key is invalid, expired or disabled. Your own balance will not be charged.',
  IMAGE_STUDIO_KEY_QUOTA:
    'This API Key has no remaining quota. Your own balance will not be charged.',
  IMAGE_STUDIO_KEY_ACCESS:
    'This API Key does not allow this request. Check its model, group and IP permissions.',
  IMAGE_STUDIO_FUNDING_CHANGED:
    'Billing settings changed in another session. Open API Key settings and confirm before generating again.',
  IMAGE_STUDIO_KEY_UNAVAILABLE:
    'Billing settings could not be verified. No image request was sent.',
  IMAGE_STUDIO_SESSION_REQUIRED:
    'Please sign in again to use the image studio.',
}

export class StudioFundingError extends Error {}

export function studioFundingMessage(code: string): string {
  return (
    fundingMessages[code] ??
    'Billing settings could not be verified. No image request was sent.'
  )
}

/** Extract only closed error codes, never expose axios config or raw responses. */
export function safeStudioError(error: unknown): StudioFundingError {
  const response = error as {
    response?: { status?: number; data?: { error?: { code?: string } } }
  }
  if (response?.response?.status === 401) {
    return new StudioFundingError(fundingMessages.IMAGE_STUDIO_SESSION_REQUIRED)
  }
  const code = response?.response?.data?.error?.code ?? ''
  return new StudioFundingError(studioFundingMessage(code))
}

export function canUseStudioFunding(funding: StudioFunding | null): boolean {
  return (
    !!funding &&
    (funding.mode === 'account' ||
      (funding.mode === 'key' && funding.key?.status === 'valid'))
  )
}
