import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from '@tanstack/react-router'
import { Archive, ArchiveRestore, AudioLines, Bot, Check, ChevronDown, ChevronRight, Circle, Ellipsis, FileCode, Gauge, LoaderCircle, MessageSquare, Network, Pencil, Plus, Share2, SquareTerminal, Shield, ShieldOff, SlidersHorizontal, X, Zap } from 'lucide-react'
import { toast } from '@/lib/toast'
import { StatusLight } from '@/components/app/brand'
import { Orb } from '@/components/app/orb'
import { useArrivals } from '@/lib/motion'
import { PageHeader } from '@/components/app/page'
import { ResponsiveDialog } from '@/components/app/responsive-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api, meQuery, unwrap } from '@/lib/api'
import { PinMenuItem } from '../pins/pins'
import { ErrorAlert } from '../auth/LoginPage'
import { FileViewerProvider } from '../files/FileViewer'
import { KeyBar } from '../terminal/KeyBar'
import { TerminalView, type Mods, type Status as TermStatus, type TerminalHandle } from '../terminal/TerminalView'
import { ModelChoices } from './ModelChoices'
import { effortNote, levelsFor, modelLabel, type ModelInfo } from './models'
import { Blocks, Prose } from './Blocks'
import { Composer, type Doc, type Img, type Upload } from './Composer'
import { Comments, CommentsButton, commentsQuery, WatchOnly, Watchers, type Comment, type Person } from './Collab'
import { FAST_HINT, REMOTE_HINT, SessionChips } from './SessionChips'
import {
  EFFORTS, FALLBACK_MODELS, PERMISSION_MODES, commandsQuery, modeLabel, profilesQuery, sessionQuery, shortPath, STATUS_LABEL,
  type PendingRequest, type PermissionMode, type Session, sessionPlace } from './data'
import { reconcilePending, type PendingChange } from './pending'
import { createLiveText, type LiveTextStore } from './live-text'
import { useArchiveSession } from './ArchiveSession'
import { ShareDialog, sharingLabel } from './ShareDialog'
import { Requests, requestSummary } from './Requests'
import { PlanUsage } from './Usage'
import { agentName, claudeOnlyNote, HARNESS, harnessOf, modeHint, offeredHarnesses, type Harness } from './harness'
import { AgentsChip, DelegationTray, delegationsQuery } from './Delegations'
import { servicesQuery, stateOf } from '../services/data'
import { tailnetStatusQuery } from '../network/NetworkPage'
import { buildTranscript, lastTurnSpoken, mergePage, mergeRaw, sessionFacts, subagents, touchedFiles, type Raw, type Subagent } from './transcript'
import { SubagentSheet, type OpenAgent } from './SubagentSheet'
import { SubagentCtx } from './ToolSteps'
import { useTopic } from '@/lib/live'
import { usePageTitle } from '@/lib/title'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'
import { useMarkSeen } from '../assistant/AssistantDock'
import { ReplyProse } from '../voice/ReplyProse'
import { unwrapVoice } from '../voice/reply'
import { openVoiceSettings, useVoice, VoiceBar, VoiceButton, voiceQuery } from '../voice/VoiceMode'

const light = (s: Session['status']) => (s === 'working' ? 'live' : s === 'waiting' ? 'waiting' : s === 'error' ? 'error' : 'idle')
const termSize = () => ({ cols: Math.max(40, Math.min(220, Math.floor(innerWidth / 8.2))), rows: Math.max(15, Math.min(80, Math.floor(innerHeight / 19))) })

/** One view per session: switching sessions mounts a fresh one, so no messages or requests carry over. */
export function SessionPage() {
  const { id } = useParams({ from: '/app/sessions/$id' })
  return <SessionView key={id} id={id} />
}

/**
 * A session somewhere other than its own page (the personal agent's panel): `header` replaces the page header, `name`
 * the agent's in the message box, `empty` shows before the first message (and can send one), and `prefix` goes before
 * each message the person sends (not before /commands).
 */
export type Embedded = {
  header: ReactNode; name?: string; empty?: (send: (text: string) => void) => ReactNode; prefix?: () => string
  /** Takes the message box's place while it's set (voice mode). */
  composer?: ReactNode
  /** Voice mode's mic, beside Attach in the message box. */
  voiceTool?: ReactNode
}

export function SessionView({ id, embedded }: { id: string; embedded?: Embedded }) {
  useMarkSeen(id)
  const me = useQuery(meQuery).data!
  const qc = useQueryClient()
  const info = useQuery(sessionQuery(id))
  // The transcript on disk is the truth: the CLI, other devices and other people add to it while this page isn't
  // looking. Re-read it whenever the page opens or comes back, and when the CLI hands back to Chat.
  // Only the latest turns come first (long sessions open fast); older ones load as you scroll up.
  const history = useQuery({
    queryKey: ['claude', 'history', id],
    queryFn: () => unwrap(api.api.claude.sessions[':id'].messages.$get({ param: { id }, query: {} })),
    staleTime: 0,
    refetchOnMount: 'always',
  })
  const [raw, setRaw] = useState<Raw[]>([])
  const [older, setOlder] = useState<Raw[]>([])
  const [hasOlder, setHasOlder] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const keepPlace = useRef<{ height: number; top: number } | null>(null)
  const [liveText] = useState(createLiveText)
  // Voice mode in their own sessions (Hamasa's panel has its own): one conversation at a time, ended on leaving.
  const { client: voice, snap: voiceSnap } = useVoice(() => '', id)
  const voiceSettings = useQuery({ ...voiceQuery, enabled: !embedded }).data
  const navigateTo = useNavigate()
  const toVoiceSettings = () => openVoiceSettings(navigateTo, { path: `/sessions/${id}`, label: 'the session' })
  const [pending, setPending] = useState<PendingRequest[]>([])
  // Tasks this session handed to other agents (their cards), where it came from, and the child open beside it.
  const delegations = useQuery(delegationsQuery(id))
  const [child, setChild] = useState<string | null>(null)
  const [settings, setSettings] = useState(false)
  const [usage, setUsage] = useState(false)
  const [tailnet, setTailnet] = useState(false)
  const [share, setShare] = useState(false)
  const [viewers, setViewers] = useState<Person[]>([])
  const [commentCount, setCommentCount] = useState(0)
  const [commentsOpen, setCommentsOpen] = useState(false)
  const commentsOpenRef = useRef(false)
  commentsOpenRef.current = commentsOpen
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  // Live permission events own the pending cards; this shields a request a live event just added/removed from being
  // undone by a stale info snapshot, until info catches up. See reconcilePending.
  const recentlyChanged = useRef(new Map<string, PendingChange>())

  const s = info.data?.session
  usePageTitle(s?.title, !embedded) // the browser tab shows the session name: "DevDash — <title>"
  const setSession = (session: Session) => qc.setQueryData(sessionQuery(id).queryKey, (old) => (old ? { ...old, session } : old))

  const letIn = (user: Person) =>
    unwrap(api.api.claude.sessions[':id'].writers[':userId'].$put({ param: { id, userId: String(user.id) }, json: { allowed: true } })).then(
      () => { toast.success(`${user.name} can send messages now.`); void info.refetch() },
      (err: Error) => toast.error(err.message),
    )

  useTopic(`session:${id}`, (e) => {
    if (e.type === 'session') setSession(e.session as Session)
    else if (e.type === 'viewers') setViewers(e.viewers as Person[])
    else if (e.type === 'access') void info.refetch()
    else if (e.type === 'join_request') {
      const user = e.user as Person
      toast(`${user.name} asks to join`, {
        description: 'They can watch. Let them send messages too?', duration: 60_000,
        action: { label: 'Let in', onClick: () => void letIn(user) },
      })
    } else if (e.type === 'comment') {
      const c = e.comment as Comment
      const cached = qc.getQueryData<{ comments: Comment[] }>(commentsQuery(id).queryKey)
      if (!cached?.comments.some((x) => x.id === c.id)) {
        setCommentCount((n) => n + 1)
        if (cached) qc.setQueryData(commentsQuery(id).queryKey, { comments: [...cached.comments, c] })
      }
      if (c.user.id !== me.id && !commentsOpenRef.current) {
        toast(`${c.user.name} commented`, { description: c.body.slice(0, 140), action: { label: 'Open', onClick: () => setCommentsOpen(true) } })
      }
    } else if (e.type === 'permission') {
      const r = e.request as PendingRequest
      stick.current = true // a question/permission arriving mid-read must scroll into view, not hide below the fold
      recentlyChanged.current.set(r.requestId, 'added')
      setPending((p) => [...p.filter((x) => x.requestId !== r.requestId), r]) // appears instantly, before info catches up
      void info.refetch() // pull the authoritative snapshot; the live add above wins until it lands
    } else if (e.type === 'delegation') {
      void delegations.refetch()
    } else if (e.type === 'permission_done') {
      const requestId = e.requestId as string
      recentlyChanged.current.set(requestId, 'removed')
      setPending((p) => p.filter((x) => x.requestId !== requestId)) // clears instantly, even if a stale info refetch is in flight
      void info.refetch()
    } else if (e.type === 'msg') {
      const m = e.msg as Raw & { event?: { type?: string; delta?: { type?: string; text?: string } } }
      if (m.type === 'stream_event') {
        if (m.parent_tool_use_id) return
        if (m.event?.type === 'message_start') liveText.reset()
        else if (m.event?.delta?.type === 'text_delta') liveText.append(m.event!.delta!.text ?? '')
        return
      }
      if (m.type === 'assistant' && !m.parent_tool_use_id) liveText.reset()
      // Live messages carry no time of their own: they happened now.
      setRaw((r) => mergeRaw(r, [m.timestamp ? m : { ...m, timestamp: new Date().toISOString() }]))
    }
  }, () => {
    void info.refetch()
    void history.refetch()
    void delegations.refetch()
  })

  useEffect(() => {
    if (!history.data) return
    setRaw((have) => mergePage(have, history.data.messages as Raw[]))
    setHasOlder((had) => had || history.data.more)
  }, [history.data])
  const all = useMemo(() => (older.length ? mergeRaw(older, raw) : raw), [older, raw])
  const loadOlder = async () => {
    const first = all.find((m) => m.uuid && !m.uuid.startsWith('turn'))?.uuid
    if (loadingOlder || !hasOlder || !first) return
    setLoadingOlder(true)
    try {
      const page = await unwrap(api.api.claude.sessions[':id'].messages.$get({ param: { id }, query: { before: first } }))
      const el = scroller.current
      if (el) keepPlace.current = { height: el.scrollHeight, top: el.scrollTop }
      setOlder((o) => [...(page.messages as Raw[]), ...o])
      setHasOlder(page.more)
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setLoadingOlder(false)
    }
  }
  // Older messages go in above what you're reading: keep it where it was on screen.
  useLayoutEffect(() => {
    const el = scroller.current
    const k = keepPlace.current
    if (!el || !k) return
    el.scrollTop = el.scrollHeight - k.height + k.top
    keepPlace.current = null
  }, [older])
  const mode = info.data?.session.mode
  const lastMode = useRef(mode)
  useEffect(() => {
    if (lastMode.current === 'cli' && mode === 'chat') void history.refetch()
    lastMode.current = mode
  }, [mode, history])
  useEffect(() => {
    if (!info.data) return
    // Info seeds the cards and is the fallback, but never clobbers a live permission event still settling.
    const fromInfo = info.data.pending as PendingRequest[]
    setPending((live) => reconcilePending(live, fromInfo, recentlyChanged.current))
    // Once info confirms a live change (lists an added one, or drops a removed one), stop shielding it.
    const present = new Set(fromInfo.map((r) => r.requestId))
    for (const [id, change] of recentlyChanged.current) {
      if (change === 'added' ? present.has(id) : !present.has(id)) recentlyChanged.current.delete(id)
    }
    setViewers(info.data.viewers)
    setCommentCount(info.data.comments)
  }, [info.data])
  const blocks = useMemo(() => buildTranscript(all), [all])
  const spokenTurn = useMemo(() => lastTurnSpoken(all), [all])
  const touched = useMemo(() => touchedFiles(blocks), [blocks])
  // What arrives while you watch (your message, Claude's reply, the turn's result) lands instead of popping in.
  const transcript = useRef<HTMLDivElement>(null)
  useArrivals(transcript, history.isSuccess ? blocks.map((b) => b.key) : undefined)
  // So a Task step can fetch its subagent's activity and know, from the live task list, whether it is still running.
  const subagentCtx = useMemo(() => ({ sessionId: id, tasks: s?.tasks ?? [] }), [id, s?.tasks])
  // Its own subagents for the agents bar, from the conversation loaded so far; the one open beside it stays open as it finishes.
  const live = s?.status === 'working' || s?.status === 'waiting'
  const subs = useMemo(() => subagents(blocks, s?.tasks ?? [], live), [blocks, s?.tasks, live])
  const [sub, setSub] = useState<OpenAgent | null>(null)
  const lastPromptAt = useMemo(() => blocks.findLast((b) => b.kind === 'user')?.at, [blocks]) as number | undefined
  const toBottom = () => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }
  useEffect(toBottom, [blocks, pending])

  const send = async (said: string, images: Img[], files: Doc[] = [], uploads: Upload[] = [], o: { newConversation?: boolean; uuid?: string } = {}) => {
    const text = embedded?.prefix && !said.startsWith('/') ? `${embedded.prefix()}\n\n${said}` : said
    const { uuid, command } = await unwrap(api.api.claude.sessions[':id'].messages.$post({
      param: { id }, json: { text, images, files: files.map(({ name, mediaType, data }) => ({ name, mediaType, data })), uploads, ...o },
    }))
    // /model and /effort: DevDash ran them (nothing went to Claude); the header shows the change, this says it.
    if (command || !uuid) {
      if (command) toast.success(command)
      void info.refetch()
      return
    }
    stick.current = true
    // The server also broadcasts it (for other devices) and may get here first: merge by uuid, never append twice.
    setRaw((r) => mergeRaw(r, [{
      type: 'user', uuid, timestamp: new Date().toISOString(),
      message: { role: 'user', content: [
        ...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })),
        ...[...files, ...uploads].map((f) => ({ type: 'document', title: f.name })),
        ...(text ? [{ type: 'text', text }] : []),
      ] },
    }]))
  }
  const interrupt = useMutation({ mutationFn: () => unwrap(api.api.claude.sessions[':id'].interrupt.$post({ param: { id } })) })
  const resume = useMutation({
    mutationFn: () => unwrap(api.api.claude.sessions[':id'].resume.$post({ param: { id } })),
    onSuccess: (r) => { setSession(r.session); void history.refetch() },
    onError: (e) => toast.error(e.message),
  })
  const discardQueued = useMutation({
    mutationFn: () => unwrap(api.api.claude.sessions[':id'].queued.discard.$post({ param: { id } })),
    onSuccess: (r) => { setSession(r.session); void history.refetch() },
    onError: (e) => toast.error(e.message),
  })
  const switchMode = useMutation({
    mutationFn: (mode: 'chat' | 'cli') => unwrap(api.api.claude.sessions[':id'].mode.$post({ param: { id }, json: { mode, ...termSize() } })),
    onSuccess: (r) => setSession(r.session),
    onError: (e) => toast.error(e.message),
  })
  const update = useMutation({
    mutationFn: (json: Parameters<Updater>[0] & { title?: string }) =>
      unwrap(api.api.claude.sessions[':id'].$patch({ param: { id }, json })),
    onSuccess: (r) => setSession(r.session),
    onError: (e) => toast.error(e.message),
  })
  const profiles = useQuery(profilesQuery).data
  const defaults = profiles?.defaults
  // @agent in the message box: the installed agents, in the member's own sessions that may delegate.
  const handOff = useMemo(() => (!embedded && delegations.data?.handOff ? offeredHarnesses(profiles?.agents as { harness: string; installed: boolean }[] | undefined).map((h) => ({ value: h, label: HARNESS[h].label })) : undefined),
    [embedded, delegations.data?.handOff, profiles?.agents])
  // In the side panel a child's own children open as pages: one panel at a time.
  const openChild = (sessionId: string) => (embedded ? void navigateTo({ to: '/sessions/$id', params: { id: sessionId } }) : setChild(sessionId))
  const afterPlanApproved = () => unwrap(api.api.claude.sessions[':id'].$patch({
    param: { id }, json: { permissionMode: defaults && defaults.permission_mode !== 'plan' ? defaults.permission_mode as PermissionMode : 'acceptEdits' },
  }))

  if (info.error) {
    return (
      <>
        {embedded?.header ?? <PageHeader title="Session" back="/sessions" />}
        <div className="p-4"><ErrorAlert error={info.error} /></div>
      </>
    )
  }
  if (!s) return <>{embedded?.header ?? <PageHeader title="Session" back="/sessions" />}<div className="flex flex-col gap-3 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16" />)}</div></>

  const canSend = info.data!.canSend
  const role = info.data!.role // a team role's session: shown as the role, not the account the team runs on
  const isOwner = info.data!.isOwner
  // Owner or full access: messages run with the owner's access, and the CLI is theirs to use.
  const fullAccess = isOwner || info.data!.access === 'full'
  const working = s.status === 'working'
  const watching = viewers.filter((v) => v.id !== me.id).length
  const showComments = s.shared || commentCount > 0
  const voiceOn = !embedded && canSend && voiceSnap.phase !== 'off'
  // Other agents' tasks and its own subagents: above the box while any runs, a chip under it once all are done.
  const agentsBar = {
    children: delegations.data?.children ?? [], subagents: subs, open: openChild,
    openSubagent: (a: Subagent) => setSub({ id: a.agentId ?? '', type: a.type, description: a.description, toolUseId: a.toolUseId }),
  }


  // File paths in the conversation open in the file viewer, relative ones from the session's folder.
  return (
    <FileViewerProvider cwd={s.cwd} username={s.owner.username} touched={touched}>
    <div className="flex h-full flex-col">
      {embedded ? embedded.header : <PageHeader back="/sessions" backOnSmall
        title={s.title}
        description={<>
          <span className="flex items-center gap-1.5">
            <StatusLight state={light(s.status)} />
            {s.status === 'waiting' && pending[0]
              ? <span className="min-w-0 truncate font-medium text-attention-foreground">{requestSummary(pending[0])}</span>
              : STATUS_LABEL[s.status]}
            {/* One line that reads as a sentence and, when it doesn't fit, is cut at its end, never mid-way. */}
            <span className="min-w-0 truncate" title={s.cwd}>
              in {sessionPlace(s)}
              {role
                ? <>, <Bot className="inline size-3 align-[-1px]" /> {role.name}, AI team</>
                : <>
                    {s.owner.id !== me.id && <>, {s.owner.name}'s</>}
                    {s.audience !== 'private' && s.owner.id === me.id && <>, <Share2 className="inline size-3 align-[-1px]" /> {sharingLabel(s)}</>}
                  </>}
              {watching > 0 && <span className="sm:hidden">, {watching} watching</span>}
            </span>
          </span>
          {/* A delegated session links back to the one that handed it the task (when they may open it). */}
          {delegations.data?.parent && (
            <Link to="/sessions/$id" params={{ id: delegations.data.parent.id }} className="block truncate hover:text-foreground hover:underline">
              Delegated from {delegations.data.parent.title}
            </Link>
          )}
        </>}
        actions={<>
          <div className="hidden xl:flex"><Watchers viewers={viewers} me={me.id} /></div>
          {showComments && <CommentsButton count={commentCount} onClick={() => setCommentsOpen(true)} />}
          <ModelMenu s={s} disabled={!canSend} isOwner={isOwner} onUpdate={(v) => update.mutate(v)} />
          {/* An agent without a CLI mode (Antigravity): its CLI tab stays, switched off, and says why. */}
          <Tabs value={s.mode} onValueChange={(v) => v !== s.mode && switchMode.mutate(v as 'chat' | 'cli')}>
            <TabsList className="pointer-coarse:h-10!">
              <TabsTrigger value="chat" disabled={!canSend || switchMode.isPending}><MessageSquare /><span className="hidden xl:inline">Chat</span></TabsTrigger>
              {HARNESS[harnessOf(s)].cli
                ? <TabsTrigger value="cli" disabled={!fullAccess || switchMode.isPending}><SquareTerminal /><span className="hidden xl:inline">CLI</span></TabsTrigger>
                : <span title={HARNESS[harnessOf(s)].noCli} aria-label={HARNESS[harnessOf(s)].noCli}><TabsTrigger value="cli" disabled><SquareTerminal /><span className="hidden xl:inline">CLI</span></TabsTrigger></span>}
            </TabsList>
          </Tabs>
          <SessionMenu s={s} isOwner={isOwner} canSend={canSend} access={info.data!.access} onUpdate={(v) => update.mutate(v)} onShare={() => setShare(true)} onRename={() => setSettings(true)} onUsage={() => setUsage(true)} onTailnet={() => setTailnet(true)} />
        </>} />}


      {s.mode === 'cli' ? (
        <CliView id={id} onEnded={() => void info.refetch()} />
      ) : (
        <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div ref={scroller} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80 }}
            className={embedded ? 'min-h-0 flex-1 overflow-y-auto px-3 py-3' : 'min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-6'}>
            <div className="mx-auto flex max-w-4xl flex-col gap-4">
              {history.isPending && s.started && [0, 1].map((i) => <Skeleton key={i} className="h-20" />)}
              {hasOlder && <Earlier loading={loadingOlder} onLoad={() => void loadOlder()} root={scroller}
                // Only when you scrolled up (or everything fits): not in the moment the page opens at the top.
                auto={() => { const el = scroller.current; return !!el && (!stick.current || el.scrollHeight <= el.clientHeight + 8) }} />}
              <ErrorAlert error={history.error} />
              {!s.started && !raw.length && (embedded?.empty?.((t) => void send(t, []).catch((err: Error) => toast.error(err.message))) ?? <p className="py-10 text-center text-muted-foreground">Tell {agentName(s.harness)} what to work on.</p>)}
              <SubagentCtx.Provider value={subagentCtx}>
                <div ref={transcript}><Blocks blocks={blocks} senders={history.data?.senders} live={working || s.status === 'waiting'} /></div>
              </SubagentCtx.Provider>
              <LiveText store={liveText} working={working} since={lastPromptAt} onGrow={toBottom} agent={embedded?.name ?? agentName(s.harness)} spoken={spokenTurn} />
              {s.status === 'error' && s.statusDetail && <ErrorAlert error={s.statusDetail} />}
              {s.stoppedBy && !working && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">Stopped by {s.stoppedBy.id === me.id ? 'you' : s.stoppedBy.name}.</span>{' '}
                    <span className="text-muted-foreground">Jobs, other sessions, Hamasa and autopilot can't wake it until {s.stoppedBy.id === me.id || isOwner ? 'you write in it or resume it' : 'it is resumed'}.
                      {s.queued > 0 && ` ${s.queued === 1 ? 'One queued message waits' : `${s.queued} queued messages wait`}: ${s.queued === 1 ? 'it goes' : 'they go'} in first.`}</span>
                  </span>
                  {isOwner && s.queued > 0 && <Button size="sm" variant="ghost" disabled={discardQueued.isPending} onClick={() => discardQueued.mutate()}>Discard queued</Button>}
                  {(isOwner || s.stoppedBy.id === me.id) && <Button size="sm" variant="outline" disabled={resume.isPending} onClick={() => resume.mutate()}>Resume</Button>}
                </div>
              )}
              <Requests sessionId={id} requests={pending} canAnswer={canSend} isOwner={isOwner} owner={s.owner.name} waitingOn={canSend ? undefined : s.owner.name} afterPlanApproved={afterPlanApproved} />
            </div>
          </div>
          <div className={cn('bg-background px-2 pt-1 pb-[max(0.5rem,env(safe-area-inset-bottom))]', embedded ? 'md:pb-3' : 'md:px-6 md:pb-4')}>
            <div className="mx-auto max-w-4xl">
              <DelegationTray {...agentsBar} isOwner={!!delegations.data?.isOwner} owner={info.data?.session.owner.name.split(' ')[0] ?? 'the owner'}
                chip={!embedded?.composer && !voiceOn && canSend} />
              {embedded?.composer ?? (voiceOn ? <VoiceBar client={voice} snap={voiceSnap} onSettings={() => { voice.stop(); toVoiceSettings() }} /> : <Composer sessionId={id} profile={s.profile} harness={harnessOf(s)} name={embedded?.name} agents={handOff} working={working || s.status === 'waiting'} startOver={isOwner} onSend={send} onStop={() => interrupt.mutate()}
                // Voice mode where they can send (their own keys and voice; a voice message is them typing). Watching only: disabled, saying why.
                tools={embedded ? embedded.voiceTool : <VoiceButton v={voiceSettings} snap={voiceSnap} onStart={() => void voice.start()} onSetup={toVoiceSettings} />}
                disabledReason={canSend ? undefined : <div className="flex items-center gap-1">
                  {!embedded && <VoiceButton v={voiceSettings} snap={voiceSnap} onStart={() => {}} onSetup={toVoiceSettings} cannot="You can only watch this session, so you can't talk to it." />}
                  <div className="min-w-0 flex-1"><WatchOnly id={id} owner={s.owner.name} onComment={() => setCommentsOpen(true)} /></div>
                </div>}
                footer={<><AgentsChip {...agentsBar} /><SessionChips s={s} isOwner={isOwner} canSend={canSend} working={working} onUpdate={(v) => update.mutate(v)}
                  onCompact={() => void send('/compact', []).catch((err: Error) => toast.error(err.message))} /></>} />)}
            </div>
          </div>
        </div>
        {!embedded && <SessionAside s={s} blocks={blocks} isOwner={isOwner} canSend={canSend} />}
        </div>
      )}
      <Comments id={id} open={commentsOpen} onOpenChange={setCommentsOpen} me={me.id} />
      {!embedded && <DelegationSheet id={child} onClose={() => setChild(null)} />}
      <SubagentSheet sessionId={id} agent={sub} running={!!sub && subs.some((a) => a.toolUseId === sub.toolUseId && a.running)} canSend={canSend} blocks={blocks} onClose={() => setSub(null)} />
      {isOwner && <RenameDialog open={settings} onOpenChange={setSettings} s={s} onSave={(title) => update.mutate({ title })} />}
      {isOwner && <TailnetDialog open={tailnet} onOpenChange={setTailnet} s={s} onUpdate={(v) => update.mutateAsync(v)} />}
      {isOwner && <ShareDialog open={share} onOpenChange={setShare} s={s} me={me.id} people={info.data!.people} writers={info.data!.writers} onSaved={() => void info.refetch()} />}
      {(isOwner || canSend) && (
        <ResponsiveDialog open={usage} onOpenChange={setUsage} title="Usage"
          description={isOwner ? USAGE_NOTE[harnessOf(s)] : `This session's own usage${HARNESS[harnessOf(s)].planLimits ? `, and ${s.owner.name}'s plan limits it runs on` : ''}. Your messages here use ${s.owner.name}'s account.`}>
          <PlanUsage profile={s.profile} harness={harnessOf(s)} sessionId={s.id} owner={isOwner ? undefined : s.owner.name} className="pb-2 text-sm" />
        </ResponsiveDialog>
      )}
    </div>
    </FileViewerProvider>
  )
}

/** A delegated session beside its parent, live, with its own message box (the session view itself). */
function DelegationSheet({ id, onClose }: { id: string | null; onClose: () => void }) {
  const s = useQuery({ ...sessionQuery(id ?? ''), enabled: !!id }).data?.session
  return (
    <Sheet open={!!id} onOpenChange={(v) => !v && onClose()}>
      <SheetContent side="right" className="w-full gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl data-[side=right]:xl:max-w-3xl">
        {id && <SessionView key={id} id={id} embedded={{
          header: (
            <SheetHeader className="gap-1 border-b px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-3">
              <SheetTitle className="truncate pr-9">{s?.title ?? 'Delegated session'}</SheetTitle>
              <SheetDescription className="flex items-center gap-1.5">
                {s && <><StatusLight state={light(s.status)} />{HARNESS[harnessOf(s)].label} · {STATUS_LABEL[s.status]} · </>}
                <Link to="/sessions/$id" params={{ id }} className="hover:text-foreground hover:underline">Open as a page</Link>
              </SheetDescription>
            </SheetHeader>
          ),
        }} />}
      </SheetContent>
    </Sheet>
  )
}

/** At the top of a long conversation: loads the turns before it, by itself as it scrolls into view (or on a tap). */
function Earlier({ loading, onLoad, root, auto }: { loading: boolean; onLoad: () => void; root: React.RefObject<HTMLDivElement | null>; auto: () => boolean }) {
  const ref = useRef<HTMLButtonElement>(null)
  const load = useRef(onLoad)
  const can = useRef(auto)
  can.current = auto
  load.current = onLoad
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting) && can.current()) load.current() }, { root: root.current, rootMargin: '400px 0px 0px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [root])
  return (
    <button ref={ref} onClick={onLoad} disabled={loading} className="self-center rounded-full px-3 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground">
      {loading ? 'Loading earlier messages…' : 'Earlier messages'}
    </button>
  )
}

/** Only this re-renders while Claude types, at most once per frame (see live-text.ts). */
const LiveText = memo(function LiveText({ store, working, since, onGrow, agent = 'Claude', spoken }: { store: LiveTextStore; working: boolean; since?: number; onGrow: () => void; agent?: string; spoken: boolean }) {
  const text = useSyncExternalStore(store.subscribe, store.get)
  const grow = useRef(onGrow)
  grow.current = onGrow
  useLayoutEffect(() => grow.current(), [text])
  if (text) return <ReplyProse text={spoken ? text : unwrapVoice(text)} />
  return working ? (
    <p className="flex items-center gap-2.5 py-1 text-sm text-muted-foreground">
      <Orb state="working" size={20} />{agent} is working… <Elapsed since={since} />
    </p>
  ) : null
})

/** How long Claude has been on this answer, counting up. */
function Elapsed({ since }: { since?: number }) {
  const [mounted] = useState(Date.now)
  const start = since && Date.now() - since < 6 * 3_600_000 ? since : mounted
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])
  const s = Math.floor((Date.now() - start) / 1000)
  return s < 3 ? null : <span className="tabular-nums">{s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`}</span>
}

/** Wide screens: what Claude is doing at a glance, beside the conversation. */
function SessionAside({ s, blocks, isOwner, canSend }: { s: Session; blocks: ReturnType<typeof buildTranscript>; isOwner: boolean; canSend: boolean }) {
  const { todos, files } = useMemo(() => sessionFacts(blocks), [blocks])
  const services = useQuery(servicesQuery).data?.services.filter((x) => x.session?.id === s.id) ?? []
  const done = todos.filter((t) => t.status === 'completed').length
  return (
    <aside aria-label="Session details" className="hidden w-72 shrink-0 flex-col gap-6 overflow-y-auto border-l p-4 text-sm xl:flex">
      {services.length > 0 && (
        <section className="flex flex-col gap-2">
          <h2 className="font-medium">Services</h2>
          <ul className="flex flex-col gap-1">
            {services.map((x) => (
              <li key={x.name}>
                <Link to="/services/$name" params={{ name: x.name }} className="flex items-center gap-2 rounded-md py-0.5 hover:underline">
                  <StatusLight state={stateOf(x).light} /><span className="font-mono">{x.name}</span><span className="ml-auto font-mono text-xs text-muted-foreground">:{x.port}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      {todos.length > 0 && (
        <section className="flex flex-col gap-2">
          <h2 className="flex items-baseline justify-between font-medium">To-dos <span className="text-xs font-normal text-muted-foreground">{done} of {todos.length}</span></h2>
          <ul className="flex flex-col gap-1.5">
            {todos.map((t, i) => (
              <li key={i} className={t.status === 'completed' ? 'flex gap-2 text-muted-foreground line-through' : 'flex gap-2'}>
                {t.status === 'completed' ? <Check className="mt-0.5 size-3.5 shrink-0 text-live" />
                  : t.status === 'in_progress' ? <LoaderCircle className="mt-0.5 size-3.5 shrink-0 animate-spin" />
                  : <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />}
                <span>{t.content}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="flex flex-col gap-2">
        <h2 className="font-medium">Changed files</h2>
        {files.length ? (
          <ul className="flex flex-col gap-1">
            {files.map((f) => (
              <li key={f.path} className="flex items-center gap-2" title={f.path}>
                <FileCode className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs">{f.path.split('/').pop()}</span>
                <span className="shrink-0 font-mono text-xs"><span className="text-live">+{f.added}</span> <span className="text-destructive">-{f.removed}</span></span>
              </li>
            ))}
          </ul>
        ) : <p className="text-muted-foreground">Nothing yet.</p>}
      </section>
      {(isOwner || canSend) && (
        <section className="flex flex-col gap-2">
          <h2 className="font-medium">Usage</h2>
          <PlanUsage profile={s.profile} harness={harnessOf(s)} sessionId={s.id} owner={isOwner ? undefined : s.owner.name} />
        </section>
      )}
      <section className="flex flex-col gap-2">
        <h2 className="font-medium">Details</h2>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
          <dt className="text-muted-foreground">Folder</dt><dd className="truncate font-mono" title={s.cwd}>{shortPath(s.cwd, s.owner.username)}</dd>
          <dt className="text-muted-foreground">Agent</dt><dd>{HARNESS[harnessOf(s)].label}</dd>
          <dt className="text-muted-foreground">Profile</dt><dd>{s.profile}</dd>
          <dt className="text-muted-foreground">Model</dt><dd>{s.model ?? `${HARNESS[harnessOf(s)].label}'s default`}</dd>
          <dt className="text-muted-foreground">Permissions</dt><dd>{modeLabel(s.permissionMode)}</dd>
          <dt className="text-muted-foreground">Owner</dt><dd>{s.owner.name}</dd>
          <dt className="text-muted-foreground">Started</dt><dd>{new Date(s.createdAt * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</dd>
        </dl>
      </section>
    </aside>
  )
}

function CliView({ id, onEnded }: { id: string; onEnded: () => void }) {
  const [status, setStatus] = useState<TermStatus>('connecting')
  const [mods, setMods] = useState<Mods>({ ctrl: false, alt: false })
  const term = useRef<TerminalHandle>(null)
  useEffect(() => { if (status === 'ended') onEnded() }, [status, onEnded])
  return (
    <>
      <div className="relative m-2 min-h-0 flex-1 overflow-hidden rounded-lg bg-term-bg p-2 md:m-4">
        <TerminalView ref={term} path={`/api/claude/sessions/${id}/cli`} onStatus={setStatus} onMods={setMods} />
        {status === 'ended' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-term-bg/95 px-6 text-center text-term-fg">
            <SquareTerminal className="size-5" />
            <p>The CLI exited. The conversation continues in Chat.</p>
          </div>
        )}
      </div>
      <KeyBar term={term} mods={mods} />
    </>
  )
}

const ADVISOR_LABEL = { sonnet: 'Sonnet', opus: 'Opus', fable: 'Fable' } as const
const ADVISOR_HINT = "A stronger model Claude consults on hard steps (Claude Code's advisor, experimental). It must be at least as capable as this session's model, and some advisors bill to usage credits. On or off applies right away; another advisor after /clear or /compact."

export type Updater = (v: {
  model?: string | null; effort?: string | null; permissionMode?: PermissionMode; shared?: boolean; sharedCanSend?: boolean; archived?: boolean
  fastMode?: boolean; remoteControl?: boolean; reachTailnet?: boolean; tailnetMcps?: { name: string; url: string }[] | null
  advisorModel?: 'sonnet' | 'opus' | 'fable' | null; fullContext?: boolean
}) => void

/** Model, effort and permissions, changed in place from the chip row. `compact`: always just the icon (a small window). */
/** Desktop uses a portaled submenu; narrow mobile viewports expand inline so choices never clip off-screen. */
function MenuSection({ mobile, open, onToggle, label, disabled, contentClassName, children }: {
  mobile: boolean; open: boolean; onToggle: () => void; label: string; disabled?: boolean; contentClassName?: string; children: ReactNode
}) {
  if (!mobile) {
    return (
      <DropdownMenuSub>
        <DropdownMenuSubTrigger disabled={disabled}>{label}</DropdownMenuSubTrigger>
        <DropdownMenuSubContent className={contentClassName}>{children}</DropdownMenuSubContent>
      </DropdownMenuSub>
    )
  }
  return (
    <>
      <DropdownMenuItem disabled={disabled} aria-expanded={open} onSelect={(e) => { e.preventDefault(); onToggle() }}>
        <ChevronRight className={cn('text-muted-foreground transition-transform duration-150', open && 'rotate-90')} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </DropdownMenuItem>
      {open && <div className="mb-1 ml-2 border-l pl-1">{children}</div>}
    </>
  )
}

export function ModelMenu({ s, disabled, isOwner, onUpdate, compact }: { s: Session; disabled: boolean; isOwner: boolean; onUpdate: Updater; compact?: boolean }) {
  const harness = harnessOf(s)
  const agent = HARNESS[harness]
  const mobile = useIsMobile()
  const [section, setSection] = useState<'permissions' | 'effort' | 'advisor' | null>(null)
  const models = useQuery({ ...commandsQuery(s.profile, harness), enabled: !disabled }).data?.models as ModelInfo[] | undefined
  const list: ModelInfo[] = models?.length ? models : harness === 'claude' ? FALLBACK_MODELS : [{ value: '', displayName: 'Default' }]
  // Claude Code's levels for its model; another agent's are its model's own, as its sessions reported them (before this
  // one starts too), else as this one reports them while it runs.
  const levels = levelsFor(harness, list, s.model, EFFORTS) ?? s.efforts
  // Another agent's fast mode is there when its model has one (Codex's), as the agent says it is now.
  const fast = harness === 'claude' ? agent.fast && { on: s.fastMode, hint: FAST_HINT } : s.fast && { on: s.fast.state === 'on', hint: `Faster answers that use more of your plan, on models ${agent.label} offers it for. Effort stays as it is.` }
  const toggle = (name: 'permissions' | 'effort' | 'advisor') => setSection((cur) => (cur === name ? null : name))
  return (
    <DropdownMenu onOpenChange={(open) => { if (!open) setSection(null) }}>
      <DropdownMenuTrigger asChild disabled={disabled}>
        {compact ? (
          <Button variant="ghost" size="icon" className="shrink-0" aria-label="Model, effort and permissions" title="Model, effort and permissions"><SlidersHorizontal /></Button>
        ) : (
        <Button variant="outline" size="sm" className="shrink-0 max-sm:size-9 max-sm:px-0" aria-label="Model, effort and permissions">
          <SlidersHorizontal className="xl:hidden" />
          <span className="hidden xl:inline">{/* Short beside the title; the menu says whose default it is. */}{modelLabel(list, s.model)}</span>
          <span className="hidden items-center gap-1 border-l pl-2 text-foreground/80 xl:flex">
            {s.permissionMode === 'bypassPermissions' ? <ShieldOff /> : <Shield />}{modeLabel(s.permissionMode)}{s.effort ? `, ${s.effort}` : ''}
            {s.fastMode && <Zap aria-label="Fast mode" />}
          </span>
          <ChevronDown className="hidden xl:block" />
        </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={mobile ? 'end' : 'start'} className="max-h-[min(32rem,var(--radix-dropdown-menu-content-available-height))] w-[min(18rem,calc(100vw-1rem))] overflow-y-auto">
        <DropdownMenuLabel>Model</DropdownMenuLabel>
        <ModelChoices models={list} harness={harnessOf(s)} value={s.model} onChange={(v) => onUpdate({ model: v })} />
        <DropdownMenuSeparator />
        <MenuSection mobile={mobile} open={section === 'permissions'} onToggle={() => toggle('permissions')}
          label={`Permissions: ${modeLabel(s.permissionMode)}`} contentClassName="w-72">
          <DropdownMenuRadioGroup value={s.permissionMode} onValueChange={(v) => onUpdate({ permissionMode: v as PermissionMode })}>
            {PERMISSION_MODES.filter((p) => agent.modes.includes(p.value)).map((p) => (
              <DropdownMenuRadioItem key={p.value} value={p.value} className="items-start">
                <span className="flex flex-col"><span>{p.label}</span><span className="text-xs text-muted-foreground">{modeHint(harness, p)}</span></span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </MenuSection>
        {agent.effort && (
          <MenuSection mobile={mobile} open={section === 'effort'} onToggle={() => toggle('effort')}
            label={`Effort: ${s.effort ?? 'auto'}`} contentClassName="w-64">
            <DropdownMenuRadioGroup value={s.effort ?? ''} onValueChange={(v) => onUpdate({ effort: v || null })}>
              <DropdownMenuRadioItem value="">Auto</DropdownMenuRadioItem>
              {/* A level picked before the levels were known stays visible, so it can be seen and changed. */}
              {[...(levels ?? []), ...(s.effort && !levels?.includes(s.effort) ? [s.effort] : [])].map((e) => <DropdownMenuRadioItem key={e} value={e} className="capitalize">{e}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <p className="px-2 py-1.5 text-xs text-muted-foreground">
              {effortNote(levels, agent.label) ?? (s.mode === 'cli' ? 'In the CLI it applies when the CLI next opens; use /effort to change it right away.' : !s.started ? 'Applies before your first message.' : 'Applies right away, even mid-answer.')}
            </p>
          </MenuSection>
        )}
        {agent.advisor && (
          <MenuSection mobile={mobile} open={section === 'advisor'} onToggle={() => toggle('advisor')}
            label={`Advisor: ${s.advisorModel ? (ADVISOR_LABEL[s.advisorModel as keyof typeof ADVISOR_LABEL] ?? s.advisorModel) : 'off'}`} contentClassName="w-72">
            <DropdownMenuRadioGroup value={s.advisorModel ?? ''} onValueChange={(v) => onUpdate({ advisorModel: (v || null) as 'sonnet' | 'opus' | 'fable' | null })}>
              <DropdownMenuRadioItem value="">Off</DropdownMenuRadioItem>
              {(Object.keys(ADVISOR_LABEL) as (keyof typeof ADVISOR_LABEL)[]).map((m) => <DropdownMenuRadioItem key={m} value={m}>{ADVISOR_LABEL[m]}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <p className="px-2 py-1.5 text-xs text-muted-foreground">{ADVISOR_HINT}</p>
          </MenuSection>
        )}
        {(fast || (agent.remote && isOwner)) && <DropdownMenuSeparator />}
        {fast && <SwitchRow label="Fast mode" checked={fast.on} onChange={(v) => onUpdate({ fastMode: v })}
          hint={`${fast.hint}${s.mode === 'cli' ? ' In the CLI it applies when the CLI next opens; /fast switches it now.' : ''}`} />}
        {isOwner && agent.remote && (
          <SwitchRow label="Remote Control" checked={s.remoteControl} onChange={(v) => onUpdate({ remoteControl: v })}
            hint={`${REMOTE_HINT}${s.mode === 'cli' ? ' In the CLI it applies when the CLI next opens; /remote-control switches it now.' : ''}`} />
        )}
        {(claudeOnlyNote(harness, !!fast) || agent.noCli) && <><DropdownMenuSeparator /><p className="px-2 py-1.5 text-xs text-muted-foreground">{[claudeOnlyNote(harness, !!fast), agent.noCli].filter(Boolean).join(' ')}</p></>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A setting with a switch and a line about what it does, inside a menu (it stays open). */
function SwitchRow({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-3 rounded-sm px-2 py-1.5 text-sm hover:bg-accent">
      <span className="flex flex-col"><span>{label}</span><span className="text-xs text-muted-foreground">{hint}</span></span>
      <Switch checked={checked} onCheckedChange={onChange} className="mt-0.5" />
    </label>
  )
}

/** What the Usage dialog shows for each agent: only what the agent itself reports. */
const USAGE_NOTE: Record<Harness, string> = {
  claude: "This session's own cost and tokens, and your Claude plan's limits (the same as /usage in Claude Code).",
  opencode: "This session's own cost and tokens, as OpenCode prices them for its model provider.",
  codex: "This session's own tokens, and your ChatGPT plan's limits, as Codex reports them. Codex reports no cost.",
  antigravity: "This session's own tokens where Antigravity reports them, and your Google plan's limits (the same as agy usage). Antigravity reports no cost.",
}

function SessionMenu({ s, isOwner, canSend, access, onUpdate, onShare, onRename, onUsage, onTailnet }: {
  s: Session; isOwner: boolean; canSend: boolean; access?: string; onUpdate: Updater; onShare: () => void; onRename: () => void; onUsage: () => void; onTailnet: () => void
}) {
  const navigate = useNavigate()
  const archive = useArchiveSession(() => void navigate({ to: '/sessions' }))
  return (
    <>
    {archive.dialog}
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Session options"><Ellipsis /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {isOwner ? (
          <>
            <DropdownMenuItem onSelect={onRename}><Pencil />Rename</DropdownMenuItem>
            <DropdownMenuItem onSelect={onUsage}><Gauge />Usage</DropdownMenuItem>
            <DropdownMenuItem onSelect={onTailnet}><Network />Reach my tailnet{s.reachTailnet ? ' · on' : ''}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openVoiceSettings(navigate, { path: `/sessions/${s.id}`, label: 'the session' })}><AudioLines />Voice mode settings</DropdownMenuItem>
            <DropdownMenuItem onSelect={onShare}>
              <Share2 />Share…<span className="ml-auto truncate text-xs text-muted-foreground">{sharingLabel(s) || 'only you'}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {s.archived
              ? <DropdownMenuItem onSelect={() => onUpdate({ archived: false })}><ArchiveRestore />Restore from archive</DropdownMenuItem>
              : <DropdownMenuItem variant="destructive" onSelect={() => archive.ask(s)}><Archive />Archive…</DropdownMenuItem>}
          </>
        ) : (
          <p className="px-2 py-1.5 text-sm text-muted-foreground">
            {s.owner.name} shared this session. {agentName(s.harness)} runs as {s.owner.name}
            {access === 'full' ? '; you have full access.' : canSend ? `; you can ask it, and ${s.owner.name} approves anything that uses their access.` : '.'}
          </p>
        )}
        {!isOwner && canSend && <DropdownMenuItem onSelect={onUsage}><Gauge />Usage</DropdownMenuItem>}
        <DropdownMenuSeparator />
        <PinMenuItem kind="session" id={s.id} />
        <DropdownMenuItem asChild><Link to="/sessions/setup">Agent setup</Link></DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    </>
  )
}

function RenameDialog({ open, onOpenChange, s, onSave }: { open: boolean; onOpenChange: (v: boolean) => void; s: Session; onSave: (t: string) => void }) {
  const [title, setTitle] = useState(s.title)
  useEffect(() => setTitle(s.title), [s.title, open])
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title="Rename session">
      <form onSubmit={(e) => { e.preventDefault(); onSave(title); onOpenChange(false) }}>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="title">Title</FieldLabel>
            <Input id="title" className="h-10" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} autoFocus />
            <FieldDescription>Shown in the session list and on Home.</FieldDescription>
          </Field>
          <Button type="submit" className="h-10" disabled={!title.trim() || title.trim() === s.title}>Save title</Button>
        </FieldGroup>
      </form>
    </ResponsiveDialog>
  )
}

/**
 * Owner-only: route this session's shell tools (ssh/curl/frida) and an optional tailnet MCP through the owner's
 * private Tailscale node. Only available while they have a connected node; Claude's own API traffic is never proxied.
 */
function TailnetDialog({ open, onOpenChange, s, onUpdate }: {
  open: boolean; onOpenChange: (v: boolean) => void; s: Session
  onUpdate: (v: { reachTailnet?: boolean; tailnetMcps?: { name: string; url: string }[] | null }) => Promise<unknown>
}) {
  const status = useQuery({ ...tailnetStatusQuery, enabled: open })
  const connected = !!status.data?.connected && !!status.data?.running
  const [reach, setReach] = useState(s.reachTailnet)
  const [mcps, setMcps] = useState<{ name: string; url: string }[]>(s.tailnetMcps ?? [])
  const [error, setError] = useState<Error | null>(null)
  const [saving, setSaving] = useState(false)
  useEffect(() => { if (open) { setReach(s.reachTailnet); setMcps(s.tailnetMcps ?? []); setError(null) } }, [open, s.reachTailnet, s.tailnetMcps])
  const setRow = (i: number, k: 'name' | 'url', v: string) => setMcps((m) => m.map((e, j) => (j === i ? { ...e, [k]: v } : e)))
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setError(null)
    try {
      const clean = reach ? mcps.filter((m) => m.url.trim()).map((m) => ({ name: m.name.trim(), url: m.url.trim() })) : []
      await onUpdate({ reachTailnet: reach, tailnetMcps: clean })
      onOpenChange(false)
    } catch (err) {
      setError(err as Error)
    } finally {
      setSaving(false)
    }
  }
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title="Reach my tailnet"
      description={`Let this session reach your private Tailscale devices by their 100.x addresses. ${harnessOf(s) === 'claude' ? 'Your own Claude/Anthropic traffic is never routed through it.' : `${HARNESS[harnessOf(s)].label}'s own calls to its model may go through it too.`}`}>
      <form onSubmit={save}>
        <FieldGroup>
          {!connected && (
            <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
              No connected tailnet node. <Link to="/network" className="underline underline-offset-4" onClick={() => onOpenChange(false)}>Connect it on the Network page</Link> first.
            </p>
          )}
          <label className="flex cursor-pointer items-start justify-between gap-3 text-sm">
            <span className="flex flex-col">
              <span className="font-medium">Route this session through my tailnet</span>
              <span className="text-xs text-muted-foreground">ssh (via the <code>tailnet-connect</code> ProxyCommand helper), curl and frida reach your 100.x devices; net_devices lists them.</span>
            </span>
            <Switch checked={reach} disabled={!connected} onCheckedChange={setReach} className="mt-0.5" />
          </label>
          {reach && (
            <Field>
              <FieldLabel>Tailnet MCP servers (optional)</FieldLabel>
              {mcps.map((m, i) => (
                <div key={i} className="flex items-center gap-2">
                  <Input className="h-10 w-28 font-mono" placeholder="name" value={m.name} onChange={(e) => setRow(i, 'name', e.target.value)} />
                  <Input className="h-10 flex-1 font-mono" placeholder="http://100.x.x.x:13337/mcp" value={m.url} onChange={(e) => setRow(i, 'url', e.target.value)} />
                  <Button type="button" size="icon" variant="ghost" className="size-10 shrink-0" aria-label="Remove" onClick={() => setMcps((v) => v.filter((_, j) => j !== i))}><X /></Button>
                </div>
              ))}
              <Button type="button" size="sm" variant="outline" className="self-start" disabled={mcps.length >= 8} onClick={() => setMcps((v) => [...v, { name: '', url: '' }])}><Plus />Add MCP</Button>
              <FieldDescription>MCP servers on your tailnet (e.g. IDA Pro), each exposed to this session over the proxy and named for the agent. Hosts must be tailnet addresses (100.x or a *.ts.net name). Up to 8.</FieldDescription>
            </Field>
          )}
          <ErrorAlert error={error} />
          <p className="text-xs text-muted-foreground">Takes effect when {agentName(s.harness)} next starts this session.</p>
          <Button type="submit" className="h-10" disabled={saving || (reach && !connected)}>{saving ? 'Saving…' : 'Save'}</Button>
        </FieldGroup>
      </form>
    </ResponsiveDialog>
  )
}
