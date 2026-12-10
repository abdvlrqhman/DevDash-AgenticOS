import { formatUsd } from './t3-usage-math'

// Keep the input and output formatting consistent with the per-answer usage in Blocks.tsx.
const kTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n))
const money = (n: number) => (n < 0.0005 ? '$0' : n < 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`)

type TokenUsage = { input: number; output: number } | { total: number | null; meteredTurns: number }

export function SessionUsage({ turns, cost, tokens, estimated = false, pricedTurns = turns }: {
  turns: number
  cost: number | null
  tokens: TokenUsage
  estimated?: boolean
  pricedTurns?: number
}) {
  const meteredTurns = 'total' in tokens ? tokens.meteredTurns : turns

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium">This session</span>
        {turns > 0 && (
          cost === null ? <span className="text-xs text-muted-foreground">Cost unavailable</span>
            : <span className="tabular-nums" title={estimated ? 'Estimated cost' : undefined}>
                {estimated && <span className="mr-1 text-xs text-muted-foreground">Est.</span>}
                {estimated ? formatUsd(cost) : money(cost)}
              </span>
        )}
      </div>
      {turns > 0 ? (
        <p className="flex flex-wrap items-center gap-x-1.5 text-xs tabular-nums text-muted-foreground">
          {'total' in tokens
            ? <span>{tokens.total === null ? 'Tokens unavailable' : `${tokens.total.toLocaleString()} tokens`}</span>
            : <><span>{kTokens(tokens.input)} in</span><span aria-hidden>·</span><span>{kTokens(tokens.output)} out</span></>}
          <span aria-hidden>·</span><span>{turns} turn{turns === 1 ? '' : 's'}</span>
        </p>
      ) : <p className="text-xs text-muted-foreground">No answers yet.</p>}
      {meteredTurns > 0 && meteredTurns < turns && (
        <p className="text-xs text-muted-foreground">Tokens from {meteredTurns} of {turns} turns</p>
      )}
      {pricedTurns > 0 && pricedTurns < turns && (
        <p className="text-xs text-muted-foreground">Cost from {pricedTurns} of {turns} turns</p>
      )}
    </div>
  )
}
