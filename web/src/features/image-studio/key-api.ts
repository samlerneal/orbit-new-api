import { api, type ApiRequestConfig } from '@/lib/api'

import {
  safeStudioError,
  type StudioBillingMode,
  type StudioFunding,
  type StudioKeyDetails,
} from './lib/studio-funding'

const endpoint = '/api/user/self/image-studio-key'
const config: ApiRequestConfig = {
  skipErrorHandler: true,
  skipAuthRefresh: true,
  skipBusinessError: true,
  disableDuplicate: true,
}

export interface StudioKeyClient {
  load: (signal?: AbortSignal) => Promise<StudioFunding>
  validate: (key: string) => Promise<StudioKeyDetails>
  save: (
    mode: StudioBillingMode,
    revision: string,
    key?: string
  ) => Promise<StudioFunding>
  remove: (revision: string) => Promise<StudioFunding>
}

// No mutation cache, storage or persistent bearer header contains the entered key.
export const studioKeyClient: StudioKeyClient = {
  async load(signal) {
    try {
      const response = await api.get<{ data: StudioFunding }>(endpoint, {
        ...config,
        signal,
      })
      return response.data.data
    } catch (error) {
      throw safeStudioError(error)
    }
  },
  async validate(key) {
    try {
      const response = await api.post<{ data: StudioKeyDetails }>(
        `${endpoint}/validation`,
        { key },
        config
      )
      return response.data.data
    } catch (error) {
      throw safeStudioError(error)
    }
  },
  async save(mode, revision, key) {
    try {
      const response = await api.put<{ data: StudioFunding }>(
        endpoint,
        { mode, revision, ...(key ? { key } : {}) },
        config
      )
      return response.data.data
    } catch (error) {
      throw safeStudioError(error)
    }
  },
  async remove(revision) {
    try {
      const response = await api.delete<{ data: StudioFunding }>(endpoint, {
        ...config,
        data: { revision },
      })
      return response.data.data
    } catch (error) {
      throw safeStudioError(error)
    }
  },
}
