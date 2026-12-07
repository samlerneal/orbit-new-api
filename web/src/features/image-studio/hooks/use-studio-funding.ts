import { useCallback, useEffect, useRef, useState } from 'react'

import { useAuthStore } from '@/stores/auth-store'

import { studioKeyClient, type StudioKeyClient } from '../key-api'
import {
  type StudioFunding,
  StudioFundingError,
  studioFundingMessage,
} from '../lib/studio-funding'

export function useStudioFunding(client: StudioKeyClient = studioKeyClient) {
  const owner = useAuthStore((state) => state.auth.user?.id ?? null)
  const ready = useAuthStore(
    (state) => state.auth.bootstrapState === 'complete'
  )
  const [snapshot, setSnapshot] = useState<{
    owner: number
    funding: StudioFunding
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)
  const epoch = useRef(0)
  const funding = ready && snapshot?.owner === owner ? snapshot.funding : null

  useEffect(() => {
    const attempt = ++epoch.current
    const controller = new AbortController()
    setSnapshot(null)
    setError(null)
    setLoading(true)
    if (ready && owner !== null) {
      void client
        .load(controller.signal)
        .then((value) => {
          if (!controller.signal.aborted && attempt === epoch.current) {
            setSnapshot({ owner, funding: value })
          }
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted && attempt === epoch.current) {
            setError(
              cause instanceof StudioFundingError
                ? cause.message
                : studioFundingMessage('')
            )
          }
        })
        .finally(() => {
          if (!controller.signal.aborted && attempt === epoch.current) {
            setLoading(false)
          }
        })
    }
    return () => {
      controller.abort()
    }
  }, [client, owner, ready, reload])

  const update = useCallback((value: StudioFunding, expectedOwner: number) => {
    const auth = useAuthStore.getState().auth
    if (auth.user?.id !== expectedOwner || auth.bootstrapState !== 'complete') {
      return
    }
    epoch.current++
    setSnapshot({ owner: expectedOwner, funding: value })
    setError(null)
    setLoading(false)
  }, [])

  return {
    funding,
    error,
    loading,
    owner,
    update,
    refresh: () => setReload((value) => value + 1),
  }
}
