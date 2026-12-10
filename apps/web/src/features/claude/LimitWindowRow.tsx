import { computeWindowPace, formatResetCountdown, type T3LimitWindowShape } from './t3-usage-math'

export function LimitWindowRow({
  window: w,
  color,
  nowMs,
  compact = false,
  missingResetText,
}: {
  window: Pick<T3LimitWindowShape, 'label' | 'remainingPercent' | 'usedPercent' | 'resetsAt' | 'windowDurationMins'>
  color: string
  nowMs: number
  compact?: boolean
  missingResetText?: string
}) {
  const remaining = Math.round(w.remainingPercent)
  const used = Math.round(w.usedPercent)
  const pace = computeWindowPace(w, nowMs)
  const resetText = formatResetCountdown(w.resetsAt, nowMs) ?? missingResetText
  const barColor = remaining <= 10 ? 'var(--destructive)' : remaining <= 25 ? 'var(--attention)' : color

  const tooltip = [
    `${remaining}% left (${used}% used)`,
    pace ? `${Math.round(pace.timeLeftPercent)}% of window time left (line marks steady pace)` : null,
    resetText,
  ].filter(Boolean).join(' · ')

  return (
    <div className="flex min-w-0 flex-col gap-1.5" title={tooltip}>
      <div className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
        <span className="min-w-0 truncate font-medium text-foreground">{w.label}</span>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          <span className="font-semibold text-foreground">{remaining}% left</span>
          {!compact && <span className="ml-1.5 hidden text-[11px] sm:inline">({used}% used)</span>}
        </span>
      </div>
      <div
        className="relative h-2.5 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-label={w.label}
        aria-valuenow={remaining}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {remaining > 0 && (
          <div
            className="h-full rounded-full transition-[width] duration-300"
            style={{ width: `${Math.max(1, w.remainingPercent)}%`, backgroundColor: barColor }}
          />
        )}
        {pace && (
          <span
            aria-hidden
            className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground/85 shadow-xs"
            style={{ left: `${pace.timeLeftPercent}%` }}
          />
        )}
      </div>
      {(pace || resetText) && (
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
          <span>
            {pace ? (
              pace.state === 'ahead'
                ? 'Ahead of pace'
                : pace.state === 'fast'
                  ? <span className="text-attention-foreground">Spending faster than reset</span>
                  : 'Steady pace'
            ) : ''}
          </span>
          {resetText && <span className="ml-auto">{resetText}</span>}
        </div>
      )}
    </div>
  )
}
