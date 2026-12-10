import { useEffect, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useMatch, useNavigate, useRouterState } from '@tanstack/react-router'
import { ArrowLeft, ArrowLeftRight, Bot, CalendarClock, Ellipsis, Eraser, ExternalLink, History, Maximize2, Minimize2, Minus, Pencil, Settings2, Share2, SlidersHorizontal, Trash2 } from 'lucide-react'
import { confirmAction } from '@/components/app/confirm'
import { NativeSelect } from '@/components/app/native-select'
import { ResponsiveDialog } from '@/components/app/responsive-dialog'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { api, unwrap } from '@/lib/api'
import { useTopic } from '@/lib/live'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { ErrorAlert } from '../auth/LoginPage'
import { modeLabel, profilesQuery, relativeTime, sessionQuery, STATUS_LABEL, type Session } from '../claude/data'
import { agentCapabilities, HARNESS, HARNESSES, harnessOf, type Harness } from '../claude/harness'
import { ModelMenu, SessionView, type Updater } from '../claude/SessionPage'
import { hamasaSharedModelsQuery, modelsApi, sharedModelChatQuery, sharedModelsQuery, type SharedModelOption } from '../shared-models/data'
import { ProjectModelSummary } from '../shared-models/ModelSummary'
import { SharedModelChat } from '../shared-models/SharedModelChatPage'
import { AgentGlyph, assistantQuery, statusDot } from './AssistantDock'
import { AGENT_NAME, pageTag, panelCoversPage, setAssistantOpen, showingSession, toggleBig, useBig } from './store'
import { openVoiceSettings, useVoice, VoiceBar, VoiceButton, voiceQuery } from '../voice/VoiceMode'
import { FollowSetting, FollowStrip } from './Following'
import { ActiveSubagentsStrip } from '../subagents/data'

type State = Awaited<ReturnType<typeof assistantQuery.queryFn & {}>>
type Schedule = State['schedules'][number]
type View = 'chat' | 'history' | 'schedules' | 'settings' | 'models'
type AgentInfo = { harness: string; installed: boolean; profiles: { name: string; providers?: string[] }[] }

/** The heading of the page the person is on (not the panel's own), for the agent's sense of "this". */
const pageHeading = () => [...document.querySelectorAll('h1')].find((h) => !h.closest('[data-assistant]'))?.textContent?.trim() || document.title
const closeOnPhones = () => { if (panelCoversPage()) setAssistantOpen(false) }

function useProjectContext() {
  const project = useRouterState({ select: ({ location }) =>
    /^\/(?:projects|tasks|approvals)\/([a-z0-9][a-z0-9-]{0,39})(?:\/|$)/.exec(location.pathname)?.[1],
  })
  const sessionId = useMatch({ from: '/app/sessions/$id', shouldThrow: false })?.params.id
  const sharedId = useMatch({ from: '/app/sessions/shared-models/$id', shouldThrow: false })?.params.id
  const session = useQuery({ ...sessionQuery(sessionId ?? ''), enabled: !!sessionId })
  const shared = useQuery({ ...sharedModelChatQuery(sharedId ?? ''), enabled: !!sharedId })
  return project ?? (!session.error ? session.data?.session.project?.slug : undefined)
    ?? (!shared.error ? shared.data?.chat.project?.slug : undefined)
}

export function AssistantPanel() {
  const q = useQuery(assistantQuery)
  const project = useProjectContext()
  const shared = useQuery(hamasaSharedModelsQuery(project))
  const [view, setView] = useState<View>('chat')
  const back = () => setView('chat')
  if (q.error) return <><Bar title={AGENT_NAME} /><div className="p-3"><ErrorAlert error={q.error} /></div></>
  if (!q.data) return <><Bar title={AGENT_NAME} /><div className="flex flex-col gap-3 p-3">{[0, 1].map((i) => <Skeleton key={i} className="h-14" />)}</div></>
  const st = q.data
  const chatId = shared.error ? null : shared.data?.chatId
  const models = shared.error ? [] : shared.data?.models ?? []
  const openModels = () => setView('models')
  if (view === 'models') return <SharedModelPicker models={models} project={project} active={!!chatId} onBack={back} />
  if (chatId && view === 'chat') return (
    <SharedModelChat key={chatId} id={chatId} header={(usage) => (
      <Bar title={AGENT_NAME}>
        {usage}
        <Button size="icon" variant="ghost" aria-label="Shared models" title="Shared models" onClick={openModels}><Share2 /></Button>
        <Button size="icon" variant="ghost" asChild>
          <Link to="/sessions/shared-models/$id" params={{ id: chatId }} aria-label="Open as a full page" onClick={() => setAssistantOpen(false)}><ExternalLink /></Link>
        </Button>
      </Bar>
    )} />
  )
  const showModels = models.length > 0 ? openModels : undefined
  if (!st.agent || view === 'settings') return <Setup st={st} onDone={back} onBack={st.agent ? back : undefined} onModels={showModels} />
  if (view === 'history') return <ConversationHistory onBack={back} />
  if (view === 'schedules') return <Schedules list={st.schedules} onBack={back} />
  return <Chat st={st} onView={setView} onModels={showModels} />
}

function SharedModelPicker({ models, project, active, onBack }: {
  models: SharedModelOption[]; project?: string; active: boolean; onBack: () => void
}) {
  const qc = useQueryClient()
  const pick = useMutation({
    mutationFn: (shareId: string | null) => unwrap(modelsApi.hamasa.$put({ json: { shareId, project } })),
    onSuccess: (result) => {
      qc.setQueryData(hamasaSharedModelsQuery(project).queryKey, result)
      void qc.invalidateQueries(sharedModelsQuery)
      onBack()
    },
  })
  return (
    <>
      <Bar title="Shared models" onBack={onBack} />
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        <p className="text-sm text-muted-foreground">Choose a shared model for a text conversation in Hamasa.</p>
        <ErrorAlert error={pick.error} />
        {!models.length && <p className="text-sm text-muted-foreground">No shared models are available here.</p>}
        {models.map((model) => (
          <div key={model.id} className="space-y-2">
            <ProjectModelSummary model={model} />
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-xs text-muted-foreground">{model.project?.name ?? 'Personal share'}</span>
              <Button size="sm" variant="outline" disabled={pick.isPending} aria-label={`Use ${model.name}`}
                onClick={() => pick.mutate(model.id)}>Use in Hamasa</Button>
            </div>
          </div>
        ))}
        {active && <Button size="sm" variant="ghost" disabled={pick.isPending} onClick={() => pick.mutate(null)}>Use my agent</Button>}
      </div>
    </>
  )
}

/** Expand (not on phones, where the chat is the whole screen already) and minimize, at the end of every top bar. */
function WindowButtons() {
  const big = useBig()
  return (
    <>
      <Button variant="ghost" size="icon" className="max-sm:hidden" aria-label={big ? 'Make smaller' : 'Expand'} title={big ? 'Make smaller' : 'Expand'} onClick={toggleBig}>
        {big ? <Minimize2 /> : <Maximize2 />}
      </Button>
      <Button variant="ghost" size="icon" aria-label="Minimize" title="Minimize (Esc, ⌘I)" onClick={() => setAssistantOpen(false)}><Minus /></Button>
    </>
  )
}

/** The chat's top bar for its inner views: back, title, the window's buttons. */
function Bar({ title, onBack, children }: { title: ReactNode; onBack?: () => void; children?: ReactNode }) {
  return (
    <header className="flex min-h-12 shrink-0 items-center gap-0.5 border-b px-2 pt-[env(safe-area-inset-top)]">
      {onBack && <Button variant="ghost" size="icon" aria-label="Back" onClick={onBack}><ArrowLeft /></Button>}
      <div className={cn('min-w-0 flex-1 truncate text-sm font-semibold', !onBack && 'pl-1')}>{title}</div>
      {children}
      <WindowButtons />
    </header>
  )
}

function Chat({ st, onView, onModels }: { st: State; onView: (v: View) => void; onModels?: () => void }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const id = st.sessionId
  useEffect(() => { showingSession(id); return () => showingSession(null) }, [id])
  const session = useQuery({ ...sessionQuery(id ?? ''), enabled: !!id }).data?.session
  const status = session?.status ?? null
  const [renaming, setRenaming] = useState(false)
  const set = (r: State) => qc.setQueryData(assistantQuery.queryKey, r)
  const fresh = useMutation({ mutationFn: () => unwrap(api.api.assistant.new.$post()), onSuccess: set, onError: (e) => toast.error(e.message) })
  const settings = useSettings()
  const agent = st.agent!
  const voiceSettings = useQuery(voiceQuery).data
  const { client: voice, snap } = useVoice(() => pageTag(`${location.pathname}${location.search}`, pageHeading()))
  const talking = snap.phase !== 'off'
  const toVoiceSettings = () => { closeOnPhones(); openVoiceSettings(navigate, { path: `${location.pathname}${location.search}`, label: 'where you were' }) }
  const active = st.schedules.filter((s) => s.enabled).length
  const other = useOtherChat(st)

  const header = (
    <header className="flex min-h-12 shrink-0 items-center gap-0.5 border-b pt-[env(safe-area-inset-top)] pr-2 pl-3">
      <AgentGlyph status={status} className="mr-1.5" />
      <div className="min-w-0 flex-1 leading-tight">
        <div className="truncate text-sm font-semibold">{AGENT_NAME}</div>
        <div className="truncate text-xs text-muted-foreground">
          {status === 'working' || status === 'waiting' ? STATUS_LABEL[status] : describe(agent, session)}
        </div>
      </div>
      {/* Model, effort and permission level, one tap away; kept for new conversations too. */}
      {session && <ModelMenu s={session} disabled={false} isOwner compact onUpdate={settings} />}
      {/* One conversation per agent: clearing this one starts it afresh (the old one is archived, not deleted). */}
      <Button variant="ghost" size="icon" aria-label="Clear conversation" title="Clear conversation" disabled={fresh.isPending} onClick={async () => {
        if (await confirmAction({
          title: 'Clear the conversation?', action: 'Clear',
          description: `Your ${HARNESS[agent.harness].label} chat with ${AGENT_NAME} starts afresh. Your other chat, schedules and settings stay.`,
        })) fresh.mutate()
      }}><Eraser /></Button>
      <Button variant="ghost" size="icon" aria-label={`Schedules${active ? ` (${active} on)` : ''}`} title="Schedules" className="relative" onClick={() => onView('schedules')}>
        <CalendarClock />
        {active > 0 && <span className="absolute top-1 right-1 min-w-3.5 rounded-full bg-muted px-0.5 text-[9px] leading-3.5 font-semibold text-foreground tabular-nums">{active}</span>}
      </Button>
      <Button variant="ghost" size="icon" aria-label="Conversation history" title="History" onClick={() => onView('history')}><History /></Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className="relative" aria-label={other?.said ? `More (your ${other.label} chat: ${other.said})` : 'More'}>
            <Ellipsis />
            {/* The other chat's news, small: it waits behind this menu, not in a bar of its own. */}
            {other?.dot && <span className={cn('absolute top-1 right-1 size-2 rounded-full ring-2 ring-background', other.dot)} />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-52">
          {onModels && <DropdownMenuItem onSelect={onModels}><Share2 />Shared models…</DropdownMenuItem>}
          {other && (
            <DropdownMenuItem disabled={other.switching} onSelect={other.switchTo}>
              <ArrowLeftRight />
              <span className="flex-1">{other.started ? `Switch to ${other.label}` : `Chat on ${other.label}`}</span>
              {other.dot && <span className={cn('size-1.5 shrink-0 rounded-full', other.dot)} />}
              {other.said && <span className="text-xs text-muted-foreground">{other.said}</span>}
            </DropdownMenuItem>
          )}
          {id && session?.started && <DropdownMenuItem onSelect={() => setRenaming(true)}><Pencil />Rename conversation…</DropdownMenuItem>}
          {id && <DropdownMenuItem onSelect={() => { closeOnPhones(); void navigate({ to: '/sessions/$id', params: { id } }) }}><ExternalLink />Open as a full page</DropdownMenuItem>}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => { closeOnPhones(); void navigate({ to: '/subagents' }) }}><Bot />Custom subagents…</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onView('settings')}><Settings2 />Settings and access…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <WindowButtons />
    </header>
  )
  const top = <>{header}<ActiveSubagentsStrip variant="panel" /><FollowStrip st={st} /></>
  if (!id) {
    return <>{header}<div className="p-4"><Button onClick={() => fresh.mutate()} disabled={fresh.isPending}>Start a conversation</Button></div></>
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SessionView key={id} id={id} embedded={{
        header: top,
        name: AGENT_NAME,
        empty: (send) => <Starters send={send} fullAccess={agent.permissionMode === 'bypassPermissions'} />,
        prefix: () => pageTag(`${location.pathname}${location.search}`, pageHeading()),
        voiceTool: <VoiceButton v={voiceSettings} snap={snap} onStart={() => void voice.start()} onSetup={toVoiceSettings} />,
        composer: talking ? <VoiceBar client={voice} snap={snap} onSettings={() => { voice.stop(); toVoiceSettings() }} /> : undefined,
      }} />
      {session && <RenameConversationDialog target={renaming ? { id, title: session.title } : null} onClose={() => setRenaming(false)} />}
    </div>
  )
}

function ConversationHistory({ onBack }: { onBack: () => void }) {
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null)
  const { data, error, isPending } = useQuery({
    queryKey: ['assistant', 'history'],
    queryFn: () => unwrap(api.api.assistant.history.$get()),
  })

  return (
    <>
      <Bar title="History" onBack={onBack} />
      <div className="min-h-0 flex-1 space-y-2 overflow-auto p-3">
        {isPending && <Skeleton className="h-14" />}
        {error && <ErrorAlert error={error} />}
        {data?.conversations.length === 0 && <p className="text-sm text-muted-foreground">No conversations yet.</p>}
        {data?.conversations.map((conversation) => (
          <div key={conversation.id} className="flex items-center gap-1 rounded-lg border pr-2 hover:bg-muted">
            <Link to="/sessions/$id" params={{ id: conversation.id }} onClick={() => setAssistantOpen(false)}
              className="min-w-0 flex-1 rounded-lg px-3 py-2 focus-visible:ring-2 focus-visible:ring-ring">
              <div className="truncate text-sm font-medium">{conversation.title}</div>
              <div className="text-xs text-muted-foreground">{relativeTime(conversation.lastActivityAt)}</div>
            </Link>
            <Button type="button" variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={`Rename ${conversation.title}`} title="Rename"
              onClick={() => setRenaming({ id: conversation.id, title: conversation.title })}>
              <Pencil />
            </Button>
          </div>
        ))}
      </div>
      <RenameConversationDialog target={renaming} onClose={() => setRenaming(null)} />
    </>
  )
}

function RenameConversationDialog({ target, onClose }: { target: { id: string; title: string } | null; onClose: () => void }) {
  const qc = useQueryClient()
  const [title, setTitle] = useState(target?.title ?? '')
  useEffect(() => { if (target) setTitle(target.title) }, [target])
  const rename = useMutation({
    mutationFn: ({ id, next }: { id: string; next: string }) => unwrap(api.api.claude.sessions[':id'].$patch({ param: { id }, json: { title: next } })),
    onSuccess: (r, { id }) => {
      qc.setQueryData(sessionQuery(id).queryKey, (old) => (old ? { ...old, session: r.session } : old))
      qc.setQueryData<{ conversations: { id: string; title: string; lastActivityAt: number }[] }>(['assistant', 'history'], (old) =>
        old ? { conversations: old.conversations.map((c) => (c.id === id ? { ...c, title: r.session.title } : c)) } : old)
      void qc.invalidateQueries({ queryKey: ['assistant', 'history'] })
      onClose()
    },
    onError: (e) => toast.error(e.message),
  })
  return (
    <ResponsiveDialog open={!!target} onOpenChange={(open) => { if (!open) onClose() }} title="Rename conversation">
      <form onSubmit={(e) => { e.preventDefault(); if (target && title.trim()) rename.mutate({ id: target.id, next: title.trim() }) }}>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="assistant-conv-title">Title</FieldLabel>
            <Input id="assistant-conv-title" className="h-10" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} autoFocus />
            <FieldDescription>Shown in conversation history and when opened as a session.</FieldDescription>
          </Field>
          <Button type="submit" className="h-10" disabled={rename.isPending || !title.trim() || title.trim() === target?.title}>Save title</Button>
        </FieldGroup>
      </form>
    </ResponsiveDialog>
  )
}

/** "Claude Code · Opus · Ask first": what it runs on and how, under its name. */
function describe(agent: NonNullable<State['agent']>, s: Session | undefined) {
  const model = (s?.model ?? agent.model)?.replace(/^.*\//, '')
  return [HARNESS[agent.harness].label, model, modeLabel(s?.permissionMode ?? agent.permissionMode)].filter(Boolean).join(' · ')
}

/**
 * Hamasa keeps a chat on each agent; the header shows the one they're in. The other one, for the … menu: its agent,
 * its dot, live (working, waiting for them, or wrote since they looked), and switching to it, which also moves where
 * schedules hand over, follow-ups wake and voice talks. None when only one agent can be used here.
 */
function useOtherChat(st: State) {
  const qc = useQueryClient()
  const agents = useQuery(profilesQuery).data?.agents as AgentInfo[] | undefined
  const current = st.agent!.harness
  const harness = HARNESSES.find((h) => h !== current)!
  const chat = st.chats.find((c) => c.harness === harness)
  const id = chat?.sessionId ?? null
  const status = useQuery({ ...sessionQuery(id ?? ''), enabled: !!id }).data?.session.status ?? null
  useTopic(id ? `session:${id}` : null, (e) => {
    if (e.type === 'session') qc.setQueryData(sessionQuery(id!).queryKey, (old) => (old ? { ...old, session: e.session as Session } : old))
  })
  const sw = useMutation({
    mutationFn: () => unwrap(api.api.assistant.switch.$post({ json: { harness } })),
    onSuccess: (r) => qc.setQueryData(assistantQuery.queryKey, r),
    onError: (e) => toast.error(e.message),
  })
  // An agent not installed on this server can't be switched to, unless a chat on it is still there to go back to.
  if (harness !== 'claude' && !chat && !agents?.find((a) => a.harness === harness)?.installed) return null
  const dot = statusDot(status, chat?.unread)
  return {
    label: HARNESS[harness].label, dot, started: !!chat,
    said: status === 'waiting' ? 'needs you' : status === 'working' ? 'working' : dot ? 'new message' : null,
    switching: sw.isPending, switchTo: () => sw.mutate(),
  }
}

/** Changes Hamasa's settings: kept for new conversations, and the current one follows (the server applies both). */
function useSettings(): Updater {
  const qc = useQueryClient()
  const m = useMutation({
    mutationFn: (json: Parameters<typeof api.api.assistant.$patch>[0]['json']) => unwrap(api.api.assistant.$patch({ json })),
    onSuccess: (r) => qc.setQueryData(assistantQuery.queryKey, r),
    onError: (e) => toast.error(e.message),
  })
  const sessionOnly = useMutation({
    mutationFn: ({ id, ...json }: { id: string; remoteControl?: boolean; advisorModel?: 'sonnet' | 'opus' | 'fable' | null }) => unwrap(api.api.claude.sessions[':id'].$patch({ param: { id }, json })),
    onError: (e) => toast.error(e.message),
  })
  const id = useQuery(assistantQuery).data?.sessionId
  return ({ model, effort, permissionMode, fastMode, reachTailnet, remoteControl, advisorModel }) => {
    // Remote Control and the advisor belong to this conversation only, not to Hamasa's settings.
    if (remoteControl !== undefined || advisorModel !== undefined) return void (id && sessionOnly.mutate({ id, remoteControl, advisorModel }))
    m.mutate({ model, effort, permissionMode, fastMode, reachTailnet })
  }
}

const STARTERS = [
  { label: 'What needs me today?', text: 'What needs my attention today? Check my tasks, sessions waiting on me, and anything failing.' },
  { label: 'Explain this page', text: 'What matters on this page right now?' },
  { label: 'Morning brief, every weekday', text: 'Every weekday at 9:00, brief me: my open tasks by priority, sessions waiting on me, and services that are down. Notify me only if something needs me.' },
  { label: 'What did my sessions do?', text: 'Summarize what my sessions did today and what each one is waiting for.' },
]

/** Before the first message: what the agent can do (in a sentence) and a few ways to start. */
function Starters({ send, fullAccess }: { send: (text: string) => void; fullAccess: boolean }) {
  return (
    <div className="flex flex-col gap-4 py-6">
      <p className="text-sm text-pretty text-muted-foreground">
        {AGENT_NAME} is your own agent across every project you can see. It answers from tasks, notes, sessions and services, starts and steers sessions for you,
        and runs schedules. {fullAccess ? 'Full access lets it act with your Linux account’s permissions.' : 'Your permission mode controls which changes need approval.'}
      </p>
      <div className="flex flex-col gap-1.5">
        {STARTERS.map((s) => (
          <button key={s.label} type="button" onClick={() => send(s.text)}
            className="rounded-lg border px-3 py-2 text-left text-sm transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
            {s.label}
          </button>
        ))}
      </div>
    </div>
  )
}

/**
 * Picking the agent to talk in (Claude Code or OpenCode) and the account it runs on. Each agent keeps its own chat:
 * picking the other one switches to it, and only another account for an agent starts its chat afresh.
 */
function Setup({ st, onDone, onBack, onModels }: { st: State; onDone: () => void; onBack?: () => void; onModels?: () => void }) {
  const current = st.agent
  const qc = useQueryClient()
  const setup = useQuery(profilesQuery)
  const agents = setup.data?.agents as AgentInfo[] | undefined
  const [harness, setHarness] = useState<Harness | null>(current?.harness ?? null)
  const [profile, setProfile] = useState<string | null>(null) // picked here; otherwise the agent's own
  const picked = harness ?? harnessOf(setup.data?.defaults)
  const chat = st.chats.find((c) => c.harness === picked)
  const installed = (h: Harness) => {
    const info = agents?.find((a) => a.harness === h)
    return h === 'claude' || (!!info?.installed && (h !== 't3code' || info.profiles.some((p) => p.providers?.length)))
  }
  const profiles = picked === 'claude'
    ? ((setup.data?.profiles as { name: string; loggedIn: boolean }[] | undefined) ?? [])
    : (agents?.find((a) => a.harness === picked)?.profiles ?? []).map((p) => ({ name: p.name, loggedIn: true }))
  // Its chat's account; for its first chat, the account new sessions get when it's their default agent.
  const want = profile ?? chat?.profile ?? (setup.data && harnessOf(setup.data.defaults) === picked ? setup.data.defaults.profile : 'default')
  const chosen = profiles.find((p) => p.name === want) ? want : (profiles[0]?.name ?? 'default')
  const save = useMutation({
    mutationFn: () => unwrap(api.api.assistant.$put({ json: { harness: picked, profile: chosen, ...(picked === 't3code' && { fullAccess: true }), tz: Intl.DateTimeFormat().resolvedOptions().timeZone } })),
    onSuccess: (r) => { qc.setQueryData(assistantQuery.queryKey, r); onDone() },
  })
  const switches = !!current && current.harness !== picked
  const restarts = !!chat && chat.profile !== chosen
  return (
    <>
      <Bar title={current ? 'Settings and access' : `Meet ${AGENT_NAME}`} onBack={onBack}>
        {onModels && <Button size="sm" variant="ghost" onClick={onModels}><Share2 />Shared models</Button>}
      </Bar>
      <form className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4" onSubmit={(e) => { e.preventDefault(); save.mutate() }}>
        {!current && (
          <p className="text-sm text-pretty text-muted-foreground">
            {AGENT_NAME} is your own agent, beside every page. It works for you across every project you can see: it answers questions, manages your tasks,
            notes and schedules, and keeps an eye on your sessions. Pick what it runs on.
          </p>
        )}
        {current && (
          <div>
            <h2 className="text-sm font-semibold">Agent</h2>
            <p className="mt-1 text-xs text-pretty text-muted-foreground">
              {AGENT_NAME} keeps a chat on each agent, with its own conversation, account and model. Pick the one you talk to; the other chat is kept
              as you left it. The … menu above the chat switches too.
            </p>
          </div>
        )}
        {setup.isPending ? <Skeleton className="h-28" /> : (
          <RadioGroup value={picked} onValueChange={(v) => { setHarness(v as Harness); setProfile(null) }} className="gap-2" aria-label="Agent">
            {HARNESSES.filter((h) => agentCapabilities(h).assistant).map((h) => {
              const tag = current?.harness === h ? 'In use' : st.chats.some((c) => c.harness === h && c.sessionId) ? 'Chat kept' : null
              return (
                <label key={h} className={cn('flex items-start gap-3 rounded-lg border p-3 text-sm has-[[data-state=checked]]:border-primary', !installed(h) && 'opacity-60')}>
                  <RadioGroupItem value={h} disabled={!installed(h)} className="mt-0.5" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2 font-medium">
                      {HARNESS[h].label}
                      {tag && <span className="rounded-full bg-muted px-1.5 text-[11px] leading-5 font-normal text-muted-foreground">{tag}</span>}
                    </span>
                    <span className="block text-muted-foreground">{installed(h) ? HARNESS[h].hint : h === 't3code' ? 'Connect a provider in your T3 Code instance under Agent setup.' : 'Not installed on this server: an admin installs it on the Server page.'}</span>
                  </span>
                </label>
              )
            })}
          </RadioGroup>
        )}
        {profiles.length > 1 && (
          <Field>
            <FieldLabel htmlFor="agent-profile">Account</FieldLabel>
            <NativeSelect id="agent-profile" value={chosen} onChange={(e) => setProfile(e.target.value)}>
              {profiles.map((p) => <option key={p.name} value={p.name}>{p.name}{p.loggedIn ? '' : ' (not signed in)'}</option>)}
            </NativeSelect>
            <FieldDescription>Its sign-in and settings. Add accounts in <Link to="/sessions/setup" className="underline" onClick={closeOnPhones}>Agent setup</Link>.</FieldDescription>
          </Field>
        )}
        {profiles.find((p) => p.name === chosen)?.loggedIn === false && (
          <p className="text-sm text-attention-foreground">This account isn't signed in. Sign in under <Link to="/sessions/setup" className="underline" onClick={closeOnPhones}>Agent setup</Link> first.</p>
        )}
        {picked === 't3code' && <p className="text-sm text-muted-foreground">Hamasa and its enabled schedules run with your Linux account’s full access, including file and shell operations. T3 Code manages its own connections.</p>}
        {current && (restarts || switches) && (
          <p className="text-xs text-pretty text-muted-foreground">
            {restarts ? `This clears your ${HARNESS[picked].label} chat and starts it afresh on this account.`
              : chat?.sessionId ? `Your ${HARNESS[picked].label} chat opens as you left it.` : `A new chat on ${HARNESS[picked].label}; your other chat stays.`}
          </p>
        )}
        <ErrorAlert error={save.error} />
        {(!current || switches || restarts) && (
          <div>
            <Button type="submit" disabled={save.isPending || setup.isPending || !installed(picked)}>
              {picked === 't3code' ? 'Use T3 Code with full access' : !current ? 'Start' : restarts ? 'Switch account' : `Switch to ${HARNESS[picked].label}`}
            </Button>
          </div>
        )}
        {current && agentCapabilities(current.harness).devdashConnections && <Access st={st} />}
        {current && <VoiceLink />}
        {current && <FollowSetting st={st} />}
      </form>
    </>
  )
}

/**
 * What Hamasa reaches beyond DevDash. It runs as the member, so their files, GitHub sign-in and the agent's own
 * connectors are always there, behind the permission level; these two are set up for it only when switched on.
 */
function Access({ st }: { st: State }) {
  const qc = useQueryClient()
  const a = st.agent!
  const save = useMutation({
    mutationFn: (json: { reachTailnet?: boolean; drive?: boolean }) => unwrap(api.api.assistant.$patch({ json })),
    onSuccess: (r) => qc.setQueryData(assistantQuery.queryKey, r),
    onError: (e) => toast.error(e.message),
  })
  const rows = [
    { key: 'reachTailnet' as const, label: 'Your tailnet', on: a.reachTailnet, connected: st.connected.tailnet, where: '/network', page: 'Network',
      hint: 'Your Tailscale devices: it can check them and connect to them (ssh, web pages, APIs).' },
    { key: 'drive' as const, label: 'Your Google Drive', on: a.drive && st.connected.drive, connected: st.connected.drive, where: '/storage', page: 'Storage',
      hint: 'Read and save files in your DevDash folder on Drive.' },
  ]
  return (
    <section className="flex flex-col gap-3 border-t pt-5">
      <div>
        <h2 className="text-sm font-semibold">Access</h2>
        <p className="mt-1 text-xs text-pretty text-muted-foreground">
          {AGENT_NAME} works as you: every project, task, note, session and service you can see, your files, and your GitHub sign-in. The permission
          level (<SlidersIcon />) decides what it does without asking.
        </p>
      </div>
      {rows.map((r) => (
        <div key={r.key} className="flex items-start gap-3">
          <div className="min-w-0 flex-1 text-sm">
            <div className="font-medium">{r.label}</div>
            <div className="text-xs text-muted-foreground">
              {r.connected ? r.hint : <>Not connected. Connect it on the <Link to={r.where} className="underline" onClick={closeOnPhones}>{r.page}</Link> page first.</>}
            </div>
          </div>
          <Switch checked={r.on} disabled={!r.connected || save.isPending} aria-label={r.label} onCheckedChange={(v) => save.mutate({ [r.key]: v })} />
        </div>
      ))}
    </section>
  )
}
/** Voice mode's settings live in Account → Voice (one place for Hamasa and every session): a way there. */
function VoiceLink() {
  const navigate = useNavigate()
  return (
    <section className="flex items-start gap-3 border-t pt-5">
      <div className="min-w-0 flex-1">
        <h2 className="text-sm font-semibold">Voice mode</h2>
        <p className="mt-1 text-xs text-pretty text-muted-foreground">Talk to {AGENT_NAME} instead of typing. Keys, voice, languages and cost are in Account → Voice.</p>
      </div>
      <Button type="button" variant="outline" size="sm" onClick={() => { closeOnPhones(); openVoiceSettings(navigate, { path: `${location.pathname}${location.search}`, label: 'where you were' }) }}>Voice settings</Button>
    </section>
  )
}
const SlidersIcon = () => <SlidersHorizontal className="inline size-3 align-[-1px]" aria-label="the sliders button" />

const fmt = (unix: number) => new Date(unix * 1000).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/**
 * What runs by itself: each schedule's prompt and time, paused or on, and when it runs next. The agent makes them. Each
 * runs in a conversation of its own, never the one being chatted in.
 */
function Schedules({ list, onBack }: { list: Schedule[]; onBack: () => void }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const refresh = () => void qc.invalidateQueries({ queryKey: ['assistant'] })
  const toggle = useMutation({
    mutationFn: (s: Schedule) => unwrap(api.api.assistant.schedules[':id'].$patch({ param: { id: String(s.id) }, json: { enabled: !s.enabled } })),
    onSuccess: refresh, onError: (e) => toast.error(e.message),
  })
  const remove = useMutation({
    mutationFn: (s: Schedule) => unwrap(api.api.assistant.schedules[':id'].$delete({ param: { id: String(s.id) } })),
    onSuccess: refresh, onError: (e) => toast.error(e.message),
  })
  const myTz = Intl.DateTimeFormat().resolvedOptions().timeZone
  return (
    <>
      <Bar title="Schedules" onBack={onBack} />
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        {!list.length && (
          <p className="p-1 text-sm text-pretty text-muted-foreground">
            Nothing scheduled. Ask {AGENT_NAME}, like “every weekday at 9, tell me what needs me” or “tomorrow at 3 pm, check the shop deploy”. It
            runs the prompt at that time in a conversation of its own, even when DevDash isn't open, and notifies you when something needs you.
          </p>
        )}
        {list.map((s) => (
          <div key={s.id} className={cn('flex flex-col gap-1.5 rounded-lg border p-3 text-sm', !s.enabled && 'text-muted-foreground')}>
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-medium text-foreground">{s.title}</span>
              {(s.runAt == null || s.enabled) && (
                <Switch checked={s.enabled} onCheckedChange={() => toggle.mutate(s)} aria-label={s.enabled ? `Pause ${s.title}` : `Resume ${s.title}`} />
              )}
              <Button variant="ghost" size="icon-sm" aria-label={`Delete ${s.title}`} onClick={async () => {
                if (await confirmAction({ title: `Delete “${s.title}”?`, action: 'Delete', destructive: true })) remove.mutate(s)
              }}><Trash2 /></Button>
            </div>
            <div className="text-xs text-muted-foreground">
              {s.when}{s.tz !== myTz && ` (${s.tz})`}
              {' · '}{s.next ? `next ${fmt(s.next)}` : s.runAt != null && s.lastRunAt ? `ran ${relativeTime(s.lastRunAt)}` : 'paused'}
            </div>
            <p className="line-clamp-2 text-xs">{s.prompt}</p>
            {s.conversation && (
              <Button variant="link" size="sm" className="h-auto self-start p-0 text-xs"
                onClick={() => { closeOnPhones(); void navigate({ to: '/sessions/$id', params: { id: s.conversation! } }) }}>
                <ExternalLink />Open its runs
              </Button>
            )}
          </div>
        ))}
      </div>
    </>
  )
}
