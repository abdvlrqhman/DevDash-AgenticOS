import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Skeleton } from '@/components/ui/skeleton'
import { LimitWindowRow } from '../claude/LimitWindowRow'
import { providerColor } from '../claude/t3-usage-math'
import { sharedModelLimitsQuery } from './data'

export function SharedModelLimits({ id, model }: { id: string; model: string }) {
  const q = useQuery(sharedModelLimitsQuery(id, model))
  const [nowMs, setNowMs] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 10_000)
    return () => clearInterval(timer)
  }, [])
  const windows = !q.error ? q.data?.windows ?? [] : []
  const color = providerColor(model.slice(0, model.indexOf('/')))

  return (
    <section aria-label="T3 Code limits" className="flex min-w-0 flex-col gap-2.5">
      <h3 className="text-xs font-medium text-muted-foreground">T3 Code limits</h3>
      {q.isPending ? <Skeleton className="h-10" /> : windows.length ? (
        windows.map((w) => (
          <LimitWindowRow key={w.kind} nowMs={nowMs} color={color} compact missingResetText="Reset time unavailable" window={{
            ...w,
            label: w.kind === 'weekly' ? 'Weekly' : w.windowDurationMins === 300 ? '5-hour session' : 'Session',
            usedPercent: 100 - w.remainingPercent,
          }} />
        ))
      ) : <p className="text-xs text-muted-foreground">Limits unavailable.</p>}
    </section>
  )
}
