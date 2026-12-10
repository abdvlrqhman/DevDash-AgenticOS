import type { T3LimitAccount, T3LimitWindow } from '../../../../agent/src/t3-usage.ts'
import { matchAntigravityPoolGroup } from '../../../../../packages/agents/t3-limits.ts'

const kinds = ['session', 'weekly'] as const
export type SharedLimitWindow = Pick<T3LimitWindow, 'remainingPercent' | 'resetsAt' | 'windowDurationMins'> & {
  kind: typeof kinds[number]
}

export function sharedLimitWindows(accounts: T3LimitAccount[], selection: string): SharedLimitWindow[] {
  const split = selection.indexOf('/')
  if (split < 1) return []
  const instanceId = selection.slice(0, split)
  // Attached usage sources can refer to the same instance but report a different account.
  const account = accounts.find((a) => a.instanceId === instanceId && a.id === `provider:${instanceId}`)
  if (!account) return []
  const pool = account.driver === 'antigravity' ? matchAntigravityPoolGroup(selection.slice(split + 1)) : null
  const windows: SharedLimitWindow[] = []
  for (const kind of kinds) {
    const candidates = account.windows.filter((w) => w.kind === kind)
    const scoped = pool ? candidates.filter((w) => w.group?.trim() === pool) : []
    const matching = scoped.length ? scoped : candidates.filter((w) => !w.group?.trim())
    const w = matching[0]
    if (matching.length !== 1 || !w || !Number.isFinite(w.remainingPercent) || w.remainingPercent < 0 || w.remainingPercent > 100) continue
    const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : NaN
    const duration = w.windowDurationMins
    windows.push({
      kind,
      remainingPercent: w.remainingPercent,
      resetsAt: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
      windowDurationMins: duration && Number.isSafeInteger(duration) && duration > 0 ? duration : null,
    })
  }
  return windows
}
