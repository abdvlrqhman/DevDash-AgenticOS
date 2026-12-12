import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RotateCw } from 'lucide-react'
import { confirmAction } from '@/components/app/confirm'
import { Button } from '@/components/ui/button'
import { api, meQuery, unwrap } from '@/lib/api'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { updateNotice, waitsFor } from './agent-update'

/** The member's own agent after a deploy: whether it still runs older code, and what it waits for. */
export const agentUpdateQuery = queryOptions({
  queryKey: ['agent-update'],
  queryFn: () => unwrap(api.api.status.agent.$get()),
  // It changes only at a deploy, and then again once the agent restarts.
  refetchInterval: (q) => (q.state.data?.behind ? 20_000 : 2 * 60_000),
})

/**
 * "Restart now" for a member's agent (your own, or anyone's for an admin), after a confirm: it cuts running answers short,
 * and the server resumes them once the agent is back on the new code.
 */
export function useRestartAgent() {
  const qc = useQueryClient()
  const restart = useMutation({
    mutationFn: (username: string) => unwrap(api.api.status.agents[':username'].restart.$post({ param: { username } })),
    onSuccess: () => {
      toast.success('Restarting. Answers that were running carry on in a few seconds.')
      // It's back on the new code within seconds (systemd restarts it).
      setTimeout(() => void qc.invalidateQueries({ queryKey: agentUpdateQuery.queryKey }), 5000)
      setTimeout(() => void qc.invalidateQueries({ queryKey: ['status'] }), 5000)
    },
    onError: (e) => toast.error(e.message),
  })
  const ask = async (username: string, name?: string) => {
    const ok = await confirmAction({
      title: name ? `Restart ${name}'s DevDash agent now?` : 'Restart your DevDash agent now?',
      description: `${name ? 'Their' : 'Your'} sessions that are answering are interrupted, and carry on by themselves once it's back, in a few seconds. One waiting for an answer stops and needs a message to carry on. Background commands they started stop, and an upload in progress has to start again.`,
      action: 'Restart now',
      destructive: true,
    })
    if (ok) restart.mutate(username)
  }
  return { ask, pending: restart.isPending }
}

/** Where the member looks most (Sessions, Agent setup): shown only while their agent waits to update. */
export function AgentUpdateNotice({ className }: { className?: string }) {
  const me = useQuery(meQuery).data
  const q = useQuery(agentUpdateQuery)
  const restart = useRestartAgent()
  if (!me || !q.data?.behind) return null
  return (
    <div role="status" className={cn('flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl bg-attention-soft px-4 py-3 text-sm text-attention-foreground', className)}>
      <span className="min-w-0 flex-1 basis-60 text-pretty">{updateNotice(q.data.holds)}</span>
      {/* An agent from before it could say what it waits for can't be restarted from here either. */}
      {q.data.holds && waitsFor(q.data.holds) && (
        <Button size="sm" variant="outline" disabled={restart.pending} onClick={() => void restart.ask(me.username)}><RotateCw />Restart now</Button>
      )}
    </div>
  )
}
