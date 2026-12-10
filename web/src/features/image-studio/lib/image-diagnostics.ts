export type ImageDiagnosticCode =
  | 'IMAGE_HTTP_ERROR'
  | 'IMAGE_NETWORK_ERROR'
  | 'IMAGE_DATA_INVALID'
  | 'IMAGE_DECODE_FAILED'
  | 'IMAGE_SIZE_MISMATCH'
  | 'IMAGE_DISPLAY_FAILED'

export type ImageDiagnosticContext = {
  requestId?: string
  httpStatus?: number
}

export type ImageDiagnostic = ImageDiagnosticContext & {
  code: ImageDiagnosticCode
  errorName?: string
}

// Diagnostics stay in the current view only. Never retain an Axios error,
// response body, arbitrary message/stack, headers, prompt, image or credential.
export function imageDiagnosticContext(
  requestId: unknown,
  httpStatus: unknown
): ImageDiagnosticContext {
  return {
    requestId:
      typeof requestId === 'string' &&
      /^\d{14}[A-Za-z0-9]{8,50}$/.test(requestId)
        ? requestId
        : undefined,
    httpStatus:
      typeof httpStatus === 'number' &&
      Number.isInteger(httpStatus) &&
      httpStatus >= 100 &&
      httpStatus <= 599
        ? httpStatus
        : undefined,
  }
}

export function imageDiagnosticErrorName(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name
  switch (name) {
    case 'Error':
    case 'TypeError':
    case 'RangeError':
    case 'EncodingError':
    case 'InvalidStateError':
    case 'NotSupportedError':
    case 'InvalidCharacterError':
    case 'QuotaExceededError':
    case 'SecurityError':
      return name
    default:
      return 'UNKNOWN'
  }
}

export class ImageRequestError extends Error {
  constructor(readonly diagnostic: ImageDiagnostic) {
    super('Image generation failed')
    this.name = 'ImageRequestError'
  }
}
