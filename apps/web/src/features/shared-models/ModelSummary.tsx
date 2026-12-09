import { Share2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { effortLabel } from '../claude/models'
import type { SharedModel } from './data'

export const thinkingLabel = (effort: string | null) => effort ? effortLabel(effort) : 'Default'

export function SharedFromAdmin({ name }: { name: string }) {
  return <Badge variant="secondary" title={name} className="gap-1.5"><Share2 className="size-3" />Shared from the Admin</Badge>
}

export function ProjectModelSummary({ model }: { model: SharedModel }) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-2 rounded-xl border bg-surface px-3.5 py-3">
      <SharedFromAdmin name={model.adminName} />
      <div className="max-w-full">
        <p className="font-medium [overflow-wrap:anywhere]">{model.name}</p>
        <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">{model.provider} · {thinkingLabel(model.effort)} thinking · {model.model}</p>
      </div>
    </div>
  )
}
