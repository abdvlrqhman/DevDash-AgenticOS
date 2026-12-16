import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { LoaderCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Textarea } from '@/components/ui/textarea'
import { api, unwrap } from '@/lib/api'
import { toast } from '@/lib/toast'
import { Blocks } from './Blocks'
import { subagentQuery } from './data'
import { subagentSteps } from './subagent-steps'
import { buildTranscript, type Block, type Raw } from './transcript'

const NONE: Block[] = []

/** A background task's subagent by its id, or one of the session's Task/Agent steps by its tool_use id (its id may be unknown). */
export type OpenAgent = { id: string; type: string; description: string; toolUseId?: string }

/**
 * A subagent's own conversation, side by side with the session: live while it runs, kept open once it finishes.
 * `blocks`: the session's, whose Task step holds another agent's subagent steps (subagentSteps).
 */
export function SubagentSheet({ sessionId, agent, running, canSend, blocks: session = NONE, onClose }: { sessionId: string; agent: OpenAgent | null; running: boolean; canSend: boolean; blocks?: Block[]; onClose: () => void }) {
  const q = useQuery({ ...subagentQuery(sessionId, agent?.toolUseId ? { toolUseId: agent.toolUseId } : { agentId: agent?.id ?? '' }, running), enabled: !!agent })
  const agentId = agent?.id || q.data?.agentId
  // One more read as it finishes, so its last steps land after polling stops.
  const { refetch } = q
  useEffect(() => { if (agent && !running) void refetch() }, [agent, running, refetch])
  const own = useMemo(() => (q.data?.messages?.length ? buildTranscript(q.data.messages as Raw[]) : []), [q.data])
  const blocks = useMemo(() => subagentSteps(own, session, agent?.toolUseId), [own, session, agent?.toolUseId])
  const kind = (agent?.type ?? 'Subagent').replace(/[-_]/g, ' ')
  const [text, setText] = useState('')
  const send = useMutation({
    mutationFn: () => unwrap(api.api.claude.sessions[':id'].subagent.message.$post({ param: { id: sessionId }, json: { agentId: agentId!, text } })),
    onSuccess: () => { setText(''); toast.success('Sent. Claude passes it on to this subagent.') },
    onError: (e) => toast.error(e.message),
  })
  return (
    <Sheet open={!!agent} onOpenChange={(v) => !v && onClose()}>
      <SheetContent side="right" className="w-full gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl data-[side=right]:xl:max-w-3xl">
        <SheetHeader className="gap-1 border-b px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-3">
          <SheetTitle className="truncate pr-9">{agent?.description || 'Subagent'}</SheetTitle>
          <SheetDescription className="capitalize">{kind} · {running ? 'running' : 'finished'}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {blocks.length
            ? <Blocks blocks={blocks} nested live={running} />
            : q.isPending
              ? <p className="flex items-center gap-2 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />Loading its conversation…</p>
              : <p className="text-sm text-muted-foreground">{running ? 'Waiting for it to start…' : 'No activity recorded for this subagent.'}</p>}
        </div>
        {canSend && agentId && (
          <form className="flex flex-col gap-2 border-t px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
            onSubmit={(e) => { e.preventDefault(); if (text.trim()) send.mutate() }}>
            <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} placeholder="Message this subagent"
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) send.mutate() }} />
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs text-muted-foreground">Goes through Claude: it reads your message and passes it on to this subagent.</p>
              <Button type="submit" size="sm" disabled={!text.trim() || send.isPending}>Send</Button>
            </div>
          </form>
        )}
      </SheetContent>
    </Sheet>
  )
}
