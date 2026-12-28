import { useEffect, useRef, useState } from 'react'
import type { Run } from '../shared/events.ts'
import { MAX_RUNS_LISTED, type RunQuery } from '../shared/ipc.ts'

type Page = { oldest: Run | null; hasMore: boolean }

/**
 * Loads the runs that match, a page at a time. `load` adds them to the runs the app knows, which can also hold older
 * ones that were loaded for something else. `isLoaded` leaves those out, so that no gap in between goes unnoticed.
 */
export function useRunPages(query: Pick<RunQuery, 'botId' | 'search'>, load: (query: RunQuery) => Promise<Run[]>) {
  const [page, setPage] = useState<Page>({ oldest: null, hasMore: false })
  const key = JSON.stringify(query)
  const wanted = useRef(key)
  const fetchPage = async (before?: string) => {
    const found = await load({ ...query, ...(before !== undefined && { before }) })
    // The user may have typed on.
    if (wanted.current !== key) return
    setPage((current) => ({ oldest: found.at(-1) ?? (before === undefined ? null : current.oldest), hasMore: found.length === MAX_RUNS_LISTED }))
  }
  useEffect(() => {
    wanted.current = key
    const timer = setTimeout(() => void fetchPage().catch(() => {}), query.search ? 200 : 0)
    return () => clearTimeout(timer)
  }, [key])
  const { oldest, hasMore } = page
  return {
    hasMore,
    isLoaded: (run: Run) => !hasMore || !oldest || run.startedAt >= oldest.startedAt,
    loadOlder: () => fetchPage(oldest?.id),
  }
}
