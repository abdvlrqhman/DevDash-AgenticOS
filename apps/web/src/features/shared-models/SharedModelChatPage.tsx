import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useParams } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUp, Gauge, MessageSquare } from 'lucide-react'
import { PageBody, PageHeader } from '@/components/app/page'
import { ResponsiveDialog } from '@/components/app/responsive-dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { ApiError, unwrap } from '@/lib/api'
import { ErrorAlert } from '../auth/LoginPage'
import { Prose } from '../claude/Prose'
import { SessionAside, SessionChangesSection, SessionDetailsSection, SessionUsageSection } from '../claude/SessionAside'
import { SessionUsage } from '../claude/SessionUsage'
import { modelsApi, sharedModelChatQuery, sharedModelsQuery } from './data'
import { SharedFromAdmin, thinkingLabel } from './ModelSummary'
import { SharedModelLimits } from './SharedModelLimits'
import { SharedModelChanges } from './SharedModelChanges'

export function SharedModelChatPage() {
  const { id } = useParams({ from: '/app/sessions/shared-models/$id' })
  return <SharedModelChat key={id} id={id} />
}

export function SharedModelChat({ id, header }: { id: string; header?: (usageButton: ReactNode) => ReactNode }) {
  const qc = useQueryClient()
  const [text, setText] = useState('')
  const [usageOpen, setUsageOpen] = useState(false)
  const request = useRef<{ id: string; text: string } | null>(null)
  const end = useRef<HTMLDivElement>(null)
  const thread = useQuery({
    ...sharedModelChatQuery(id),
    refetchInterval: (q) => q.state.data?.turns.at(-1)?.status === 'working' ? 1000 : 10_000,
  })
  const inaccessible = thread.error instanceof ApiError && thread.error.status === 404
  const chat = inaccessible ? undefined : thread.data?.chat
  const turns = inaccessible ? undefined : thread.data?.turns
  const usage = inaccessible ? undefined : thread.data?.usage
  const latest = turns?.at(-1)
  const send = useMutation({
    mutationFn: (message: { id: string; text: string }) => unwrap(modelsApi.chats[':id'].messages.$post({ param: { id }, json: message })),
    onSuccess: async () => {
      request.current = null
      setText('')
      await qc.invalidateQueries(sharedModelChatQuery(id))
      void qc.invalidateQueries(sharedModelsQuery)
    },
  })
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!chat?.share.available || !text.trim() || latest?.status === 'working' || send.isPending) return
    const body = text.trim()
    if (request.current?.text !== body) request.current = { id: crypto.randomUUID(), text: body }
    send.mutate(request.current)
  }
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest' })
  }, [latest?.id, latest?.status])

  const changes = chat?.project && chat.share.available
    ? <SharedModelChanges id={id} project={chat.project.slug} />
    : <SessionChangesSection />
  const usageSummary = usage && (
    <div className="flex min-w-0 flex-col gap-4">
      <SessionUsage turns={usage.completedReplies} tokens={{ total: usage.totalTokens, meteredTurns: usage.meteredReplies }}
        cost={usage.estimatedCostUsd} estimated pricedTurns={usage.pricedReplies} />
      {chat?.share.available && <SharedModelLimits id={id} model={chat.share.model} />}
    </div>
  )
  const details = chat && (
    <SessionDetailsSection>
      {chat.project && <><dt className="text-muted-foreground">Project</dt><dd className="break-words">{chat.project.name}</dd></>}
      <dt className="text-muted-foreground">Agent</dt><dd>T3 Code</dd>
      <dt className="text-muted-foreground">Provider</dt><dd className="break-words">{chat.share.provider}</dd>
      <dt className="text-muted-foreground">Model</dt><dd className="font-mono [overflow-wrap:anywhere]">{chat.share.model}</dd>
      <dt className="text-muted-foreground">Thinking level</dt><dd>{thinkingLabel(chat.share.effort)}</dd>
      <dt className="text-muted-foreground">Last activity</dt>
      <dd>{new Date(chat.updatedAt * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</dd>
    </SessionDetailsSection>
  )
  const usageButton = usageSummary && (
    <Button variant="ghost" size="icon" className={header ? undefined : 'xl:hidden'} aria-label="Usage" title="Usage" onClick={() => setUsageOpen(true)}><Gauge /></Button>
  )

  return (
    <div className="flex h-full flex-col">
      {header ? header(usageButton) : <PageHeader title={chat?.title ?? 'Shared model chat'} back={chat?.project ? `/projects/${chat.project.slug}` : '/sessions/shared-models'}
        description={chat?.project ? `${chat.project.name} · ${chat.share.name}` : chat?.share.name}
        actions={usageButton} />}
      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 overflow-y-auto">
          <PageBody className="min-h-full max-w-3xl gap-5">
            <ErrorAlert error={thread.error} />
            {thread.isPending && <Spinner className="mx-auto mt-8" />}
            {chat && turns && (
              <>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b pb-4">
                  {header && <p className="w-full font-semibold [overflow-wrap:anywhere]">{chat.share.name}</p>}
                  <SharedFromAdmin name={chat.share.adminName} />
                  <p className="text-sm text-muted-foreground">{chat.share.provider} · {thinkingLabel(chat.share.effort)} thinking · Private text chat</p>
                </div>
                {!turns.length && <div className="flex flex-1 flex-col items-center justify-center gap-3 py-12 text-center">
                  <MessageSquare className="size-6 text-muted-foreground" />
                  <p className="text-lg font-semibold">{chat.share.name}</p>
                </div>}
                <div className="flex flex-col gap-6" aria-live="polite">
                  {turns.map((turn) => (
                    <div key={turn.id} className="flex min-w-0 flex-col gap-4">
                      <p dir="auto" className="max-w-[85%] self-end rounded-2xl bg-surface-2 px-4 py-2.5 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.prompt}</p>
                      {turn.reply && <div className="min-w-0 [overflow-wrap:anywhere]"><Prose text={turn.reply} /></div>}
                      {turn.status === 'working' && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner />Waiting for {chat.share.name}…</p>}
                      {turn.status === 'failed' && <p className="text-sm text-muted-foreground">The model could not reply.{chat.share.available && ' You can send your message again.'}</p>}
                    </div>
                  ))}
                  <div ref={end} />
                </div>
                {chat.share.available ? (
                  <form className="sticky bottom-0 mt-auto grid gap-2 bg-background pt-3" onSubmit={submit}>
                    <ErrorAlert error={send.error} />
                    <div className="flex items-end gap-2 rounded-2xl border bg-surface p-2 shadow-xs focus-within:ring-1 focus-within:ring-ring/40">
                      <Textarea aria-label="Message" value={text} onChange={(e) => setText(e.target.value)} maxLength={16_000}
                        rows={2} placeholder="Write a message" disabled={send.isPending}
                        className="min-h-12 flex-1 resize-none border-0 bg-transparent text-base shadow-none focus-visible:ring-0 md:text-sm dark:bg-transparent" />
                      <Button size="icon" className="rounded-full" type="submit" aria-label="Send message" disabled={!text.trim() || latest?.status === 'working' || send.isPending}>
                        {send.isPending ? <Spinner /> : <ArrowUp />}
                      </Button>
                    </div>
                  </form>
                ) : <p className="mt-auto rounded-2xl bg-surface p-4 text-sm text-muted-foreground">
                  {chat.project ? 'This project model is unavailable. You can still read this chat.' : 'Model access was revoked. You can still read this chat.'}
                </p>}
              </>
            )}
          </PageBody>
        </div>
        {!header && chat && (
          <SessionAside>
            {changes}
            {usageSummary && <SessionUsageSection>{usageSummary}</SessionUsageSection>}
            {details}
          </SessionAside>
        )}
      </div>
      {usageSummary && (
        <ResponsiveDialog open={usageOpen} onOpenChange={setUsageOpen} title="Session details">
          <div className="flex flex-col gap-6 text-sm">{changes}<SessionUsageSection>{usageSummary}</SessionUsageSection>{details}</div>
        </ResponsiveDialog>
      )}
    </div>
  )
}
