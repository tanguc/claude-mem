import { useEffect, useState } from 'react'
import type { StarCountRead } from '@/live/github-star-count'

/** Fork (tanguc/claude-mem): no GitHub call from the page, so no star count is shown. */
const readStarCount = async (): Promise<number | null> => null

/**
 * The claude-mem repo's GitHub star count. `wanted` puts off the read until the count can be seen: My Work's header
 * shows it only inside its "…" menu, so it asks when the menu first opens. Reading until GitHub answers (at most
 * GITHUB_STARS_TIMEOUT_MS), then the count, or `unavailable` when GitHub gave none (the reason is in the console).
 */
export function useGitHubStarCount(wanted = true): StarCountRead {
  const [read, setRead] = useState<StarCountRead>({ state: 'reading' })
  useEffect(() => {
    if (!wanted) return
    let cancelled = false
    void readStarCount().then((count) => {
      if (!cancelled) setRead(count === null ? { state: 'unavailable' } : { state: 'read', count })
    })
    return () => { cancelled = true }
  }, [wanted])
  return read
}
