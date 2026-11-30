import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { ChevronDown, Gauge, LogIn, Plug, Plus, RotateCw } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { confirmAction } from '@/components/app/confirm'
import { toast } from '@/lib/toast'
import { StatusLight } from '@/components/app/brand'
import { PageBody, PageHeader } from '@/components/app/page'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { api, unwrap } from '@/lib/api'
import { ErrorAlert } from '../auth/LoginPage'
import { FALLBACK_MODELS, PERMISSION_MODES, profilesQuery, useOfferedModels, type PermissionMode } from './data'
import { describeMemory, memoryQuery } from './memory'
import { HARNESS, HARNESSES, harnessOf } from './harness'
import { ModelField, ThinkingLevelField } from './ModelChoices'
import { effortLevels, type ModelInfo } from './models'

type Profile = { name: string; loggedIn: boolean; authMethod: string | null; email: string | null; plan: string | null; memory: boolean }
type Defaults = { harness: string; profile: string; model: string | null; effort: string | null; permission_mode: string; open_in: 'chat' | 'cli' }
/** Another coding agent on this server, as the member's agent sees it (apps/agent/src/harness.ts). */
type Agent = { harness: string; installed: boolean; version: string | null; profiles: { name: string; pool?: boolean; providers: string[] }[]; error?: string }

const profileName = (p: Profile) => (p.name === 'default' ? 'Default' : p.name)

export function SetupPage() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const q = useQuery(profilesQuery)
  const profiles = (q.data?.profiles as Profile[] | undefined) ?? []
  const [name, setName] = useState('')
  const create = useMutation({
    mutationFn: () => unwrap(api.api.claude.profiles.$post({ json: { name, harness: 'claude' } })),
    onSuccess: () => {
      toast.success(`Profile ${name} added`)
      setName('')
      void qc.invalidateQueries({ queryKey: profilesQuery.queryKey })
    },
  })
  const syncPool = useMutation({
    mutationFn: () => unwrap(api.api.claude.t3.pool.sync.$post()),
    onSuccess: async result => {
      toast.success(result.message)
      await Promise.all([
        qc.invalidateQueries({ queryKey: profilesQuery.queryKey }),
        qc.invalidateQueries({ queryKey: ['claude', 'commands', 't3code'] }),
        qc.invalidateQueries({ queryKey: ['claude', 'commands', 'opencode'] }),
      ])
    },
  })
  const login = (p: string) => navigate({ to: '/terminal', search: { open: `login-${p}` } })

  return (
    <>
      <PageHeader title="Agent setup" back="/sessions" />
      <PageBody className="gap-12 py-8 md:py-12">
        <Group title="Claude Code profiles" description="A profile is its own Claude configuration: settings, skills, agents, plugins, memory and sign-in. The same Claude account can sign in to any number of profiles.">
          <ErrorAlert error={q.error} />
          {/* Whether Claude can work at all: each profile's sign-in, the boldest thing on the page. */}
          {q.isPending ? <Skeleton className="h-[4.5rem] rounded-2xl" /> : (
            <ul className="flex flex-col gap-0.5 rounded-2xl bg-surface p-1.5">
              {profiles.map((p) => (
                <li key={p.name} className="flex items-center gap-3 rounded-xl px-3 py-3">
                  <span className="flex size-5 shrink-0 items-center justify-center"><StatusLight state={p.loggedIn ? 'live' : 'idle'} /></span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{profileName(p)}</span>
                    <span className="block text-sm text-pretty text-muted-foreground">
                      {p.loggedIn ? [p.email, p.plan, p.authMethod === 'apiKey' ? 'API key' : null].filter(Boolean).join(', ') || 'Signed in' : 'Not signed in. Sessions can’t start with it yet.'}
                    </span>
                  </span>
                  {p.loggedIn
                    ? <Button size="sm" variant="ghost" className="hover:bg-surface-2 dark:hover:bg-surface-2" onClick={() => login(p.name)}><LogIn />Sign in again</Button>
                    : <Button size="sm" onClick={() => login(p.name)}><LogIn />Sign in</Button>}
                </li>
              ))}
            </ul>
          )}
          <form onSubmit={(e: FormEvent) => { e.preventDefault(); if (name) create.mutate() }} className="flex items-end gap-2">
            <Field className="flex-1">
              <FieldLabel htmlFor="new-profile">New profile</FieldLabel>
              <Input id="new-profile" placeholder="work" value={name} maxLength={21} className="h-9"
                onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
            </Field>
            <Button type="submit" variant="outline" className="h-9" disabled={!name || create.isPending}><Plus />Add</Button>
          </form>
          <ErrorAlert error={create.error} />
          <p className="text-sm text-pretty text-muted-foreground">
            Signing in opens a terminal running Claude's own sign-in. Open the link it prints, approve, then paste the code back. DevDash never sees your Claude credentials.
          </p>
        </Group>
        {!q.isPending && profiles.length > 0 && <MemorySection profiles={profiles} />}
        {q.data && <OpenCodeSection agent={(q.data.agents as Agent[]).find((a) => a.harness === 'opencode')} onConnect={(p, kind) => navigate({ to: '/terminal', search: { open: `oc-${kind}-${p}` } })} />}
        {q.data && (
          <Group title="Account pool" description="Link accounts and choose which ones handle requests. Antigravity accounts share a native Antigravity provider in T3 Code.">
            <div className="flex flex-wrap gap-2">
              {(['Codex', 'Antigravity', 'Claude'] as const).map(provider => (
                <Button key={provider} size="sm" variant="outline" onClick={() => navigate({ to: '/terminal', search: { open: `pool-${provider.toLowerCase()}` } })}>
                  <Plus />Add {provider} account
                </Button>
              ))}
              <Button size="sm" variant="ghost" disabled={syncPool.isPending} onClick={() => syncPool.mutate()}>
                {syncPool.isPending ? <Spinner /> : <RotateCw />}Sync to T3 Code
              </Button>
            </div>
            <PoolAccounts />
            <ErrorAlert error={syncPool.error} />
          </Group>
        )}
        {q.data && <T3CodeSection agent={(q.data.agents as Agent[]).find((a) => a.harness === 't3code')} onTerminal={(tab) => navigate({ to: '/terminal', search: { open: tab } })} />}
        {q.data && <DefaultsCard profiles={profiles} agents={q.data.agents as Agent[]} initial={q.data.defaults} />}
      </PageBody>
    </>
  )
}

function PoolAccounts() {
  const qc = useQueryClient()
  const endpoint = api.api.claude.pool.settings
  const q = useQuery({ queryKey: ['pool-settings'], queryFn: () => unwrap(endpoint.$get()), refetchInterval: 30_000 })
  const change = useMutation({
    mutationFn: (json: Parameters<typeof endpoint.$patch>[0]['json']) => unwrap(endpoint.$patch({ json })),
    onSuccess: async () => {
      await Promise.all([['pool-settings'], ['pool-usage'], profilesQuery.queryKey].map(queryKey => qc.invalidateQueries({ queryKey })))
    },
  })
  if (q.error) return <ErrorAlert error={q.error} />
  if (!q.data) return <Skeleton className="h-16 rounded-xl" />
  if (!q.data.accounts.length) return <p className="text-sm text-muted-foreground">No accounts linked.</p>
  return (
    <div className="grid gap-3">
      <label className="flex items-center gap-3 text-sm">Rotation
        <select className="rounded-lg border bg-background p-2" value={q.data.strategy ?? ''} disabled={change.isPending}
          onChange={e => change.mutate({ action: 'strategy', value: e.target.value as 'round-robin' | 'fill-first' | 'weighted-round-robin' })}>
          <option value="round-robin">Round robin</option><option value="fill-first">Fill first</option><option value="weighted-round-robin">Weighted round robin</option>
        </select>
      </label>
      <p className="text-xs text-muted-foreground">Higher priority accounts go first. Rotation applies to eligible accounts at the same priority.</p>
      <ul className="grid gap-2">
        {q.data.accounts.map(a => <li key={a.id} className="flex flex-wrap items-center gap-3 rounded-xl bg-surface p-3">
          <div className="min-w-0 flex-1"><div className="break-all text-sm font-medium">{a.label}</div><div className="text-xs capitalize text-muted-foreground">{a.driver}</div></div>
          <form key={a.priority} className="flex items-center gap-2" onSubmit={e => {
            e.preventDefault()
            const value = Number(new FormData(e.currentTarget).get('priority'))
            change.mutate({ action: 'priority', id: a.id, value })
          }}>
            <label className="text-xs">Priority <Input name="priority" aria-label={'Priority for ' + a.label} className="h-8 w-20" type="number" step="1" min="-10000" max="10000" defaultValue={a.priority} required /></label>
            <Button size="sm" variant="outline" type="submit" disabled={change.isPending}>Save</Button>
          </form>
          {q.data?.strategy === 'weighted-round-robin' && <form key={'weight-' + a.weight} className="flex items-center gap-2" onSubmit={e => {
            e.preventDefault()
            change.mutate({ action: 'weight', id: a.id, value: Number(new FormData(e.currentTarget).get('weight')) })
          }}>
            <label className="text-xs">Weight <Input name="weight" type="number" className="h-8 w-20" min="0" max="1000000" step="1" defaultValue={a.weight} required /></label>
            <Button size="sm" type="submit" variant="outline" disabled={change.isPending}>Save</Button>
          </form>}
          <Button size="sm" variant="ghost" disabled={change.isPending} onClick={async () => {
            if (await confirmAction({ title: 'Remove pooled account?', description: a.label + ' will stop receiving pool requests.', action: 'Remove' })) change.mutate({ action: 'remove', id: a.id })
          }}>Remove</Button>
        </li>)}
      </ul>
      <ErrorAlert error={change.error} />
    </div>
  )
}

function T3CodeSection({ agent, onTerminal }: { agent: Agent | undefined; onTerminal: (tab: 't3-connect' | 't3-pair' | 't3-status') => void }) {
  const qc = useQueryClient()
  const connected = !!agent?.installed && !agent.error
  const providers = agent?.profiles.find((p) => p.name === 'default')?.providers ?? []

  const syncT3Queries = async () => {
    const data = await unwrap(api.api.claude.profiles.$get({ query: { refresh: 'true' } }))
    qc.setQueryData(profilesQuery.queryKey, data)
    await qc.invalidateQueries({ queryKey: ['claude', 'commands', 't3code'] })
    return data
  }

  const refresh = useMutation({
    mutationFn: syncT3Queries,
    onSuccess: () => toast.success('T3 Code connection refreshed'),
  })

  const connect = useMutation({
    mutationFn: () => unwrap(api.api.claude.t3.connect.$post()),
    onSuccess: async (res) => {
      await syncT3Queries()
      const found = res.agent?.profiles?.find((p) => p.name === 'default')?.providers ?? []
      if (found.length) {
        toast.success(res.renewed ? 'T3 Code credential renewed' : `T3 Code connected (${found.join(', ')})`)
      } else {
        toast.success(res.renewed ? 'T3 Code credential renewed. Pair T3 Code to connect providers.' : 'T3 Code connected. Pair T3 Code to add model providers.')
      }
    },
  })

  const disconnect = useMutation({
    mutationFn: () => unwrap(api.api.claude.t3.disconnect.$post()),
    onSuccess: async () => {
      await syncT3Queries()
      toast.success('T3 Code disconnected')
    },
  })

  const busy = connect.isPending || disconnect.isPending || refresh.isPending
  const error = connect.error || disconnect.error || refresh.error

  const handleDisconnect = async () => {
    const ok = await confirmAction({
      title: 'Disconnect T3 Code?',
      description: 'Revokes DevDash’s T3 OAuth session and removes ~/.config/devdash/t3code.json from your account. Your T3 Code chats and providers stay untouched.',
      action: 'Disconnect',
      destructive: true,
    })
    if (ok) disconnect.mutate()
  }

  return (
    <Group title="T3 Code connection" description="Use the providers and models connected in T3 Code. Sessions open in Chat and keep their conversation in T3 Code.">
      <div className="flex flex-col gap-3 rounded-2xl bg-surface px-4 py-3.5 text-sm sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center sm:mt-0"><StatusLight state={connected ? 'live' : 'idle'} /></span>
          <span className="min-w-0 flex-1">
            <span className="block font-medium">{connected ? 'Connected' : 'Not connected'}</span>
            <span className="block text-pretty text-muted-foreground">
              {agent?.error || (connected
                ? providers.join(', ') || 'No model providers connected yet. Pair T3 app to sign in to providers, then refresh.'
                : 'Start your account’s T3 Code service and link it in one click, or run the setup helper in Terminal.')}
            </span>
            {connected && agent?.version && <span className="block text-muted-foreground">T3 Code {agent.version}</span>}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 pl-8 sm:pl-0">
          {!connected ? (
            <Button size="sm" disabled={busy} onClick={() => connect.mutate()}>
              {connect.isPending ? <Spinner /> : <Plug />}Connect T3 Code
            </Button>
          ) : (
            <>
              {!providers.length && (
                <Button size="sm" disabled={busy} onClick={() => onTerminal('t3-pair')}>
                  <LogIn />Pair T3 app
                </Button>
              )}
              <Button size="sm" variant="outline" asChild>
                <Link to="/usage"><Gauge />Usage</Link>
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => refresh.mutate()}>
                <RotateCw className={refresh.isPending ? 'animate-spin' : ''} />Refresh
              </Button>
            </>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant={connected ? 'ghost' : 'outline'} className={connected ? 'hover:bg-surface-2 dark:hover:bg-surface-2' : undefined} disabled={busy}>
                {connected ? 'Manage' : 'Setup tools'}<ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuItem className="flex-col items-start gap-0" onSelect={() => onTerminal('t3-pair')}>
                <span>Pair T3 app (add providers)</span>
                <span className="text-xs text-muted-foreground">Show a pairing code & QR to sign into Claude, Codex, OpenCode, or Antigravity</span>
              </DropdownMenuItem>
              {connected && (
                <DropdownMenuItem className="flex-col items-start gap-0" onSelect={() => connect.mutate()}>
                  <span>Reconnect / renew credential</span>
                  <span className="text-xs text-muted-foreground">Mint a fresh member OAuth session and revoke the previous one</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem className="flex-col items-start gap-0" onSelect={() => onTerminal('t3-connect')}>
                <span>Open setup script in terminal</span>
                <span className="text-xs text-muted-foreground">Run deploy/t3-setup.mjs interactively in DevDash Terminal</span>
              </DropdownMenuItem>
              <DropdownMenuItem className="flex-col items-start gap-0" onSelect={() => onTerminal('t3-status')}>
                <span>Check T3 status in terminal</span>
                <span className="text-xs text-muted-foreground">Inspect binary, service port, listener ownership, and providers</span>
              </DropdownMenuItem>
              {!connected && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => refresh.mutate()}>Refresh connection</DropdownMenuItem>
                </>
              )}
              {connected && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" className="flex-col items-start gap-0" onSelect={() => void handleDisconnect()}>
                    <span>Disconnect T3 Code</span>
                    <span className="text-xs text-muted-foreground">Revoke DevDash’s OAuth session and remove t3code.json</span>
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <ErrorAlert error={error} />
      <p className="text-sm text-pretty text-muted-foreground">
        One-click connect starts your account’s loopback T3 Code service and saves a private credential in ~/.config/devdash/t3code.json (never in DevDash). Chat and Hamasa use Full access.
      </p>
    </Group>
  )
}

/** OpenCode: whether it's installed, and per profile the model providers it connected (their keys stay in the member's account). */
/** OpenCode's sign-ins (agent opencode.ts SIGN_INS): its own account, its Go subscription's key, or any provider. */
const SIGN_INS = [
  { kind: 'acct', label: 'OpenCode account', hint: 'Zen and your Console plans: enter a code on any device' },
  { kind: 'go', label: 'OpenCode Go', hint: 'Paste the key from opencode.ai/console' },
  { kind: 'login', label: 'Another provider', hint: 'Anthropic, OpenAI or ChatGPT, GitHub Copilot, Google, OpenRouter…' },
] as const

function OpenCodeSection({ agent, onConnect }: { agent: Agent | undefined; onConnect: (profile: string, kind: string) => void }) {
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const create = useMutation({
    mutationFn: () => unwrap(api.api.claude.profiles.$post({ json: { name, harness: 'opencode' } })),
    onSuccess: () => {
      toast.success(`OpenCode profile ${name} added`)
      setName('')
      void qc.invalidateQueries({ queryKey: profilesQuery.queryKey })
    },
  })
  return (
    <Group title="OpenCode profiles" description="OpenCode is an open-source coding agent that works with any model provider: Anthropic, OpenAI, Google, OpenRouter, GitHub Copilot, local models and more. Each profile has its own provider sign-ins and sessions. Pick OpenCode as the agent when you start a session.">
      {!agent?.installed ? (
        <div className="flex items-center gap-3 rounded-2xl bg-surface px-4 py-3.5 text-sm">
          <span className="flex size-5 shrink-0 items-center justify-center"><StatusLight state="idle" /></span>
          <span className="min-w-0 flex-1"><span className="block font-medium">Not installed</span><span className="block text-muted-foreground">An admin can install it from the Server page.</span></span>
        </div>
      ) : (
        <>
          <ul className="flex flex-col gap-0.5 rounded-2xl bg-surface p-1.5">
            {agent.profiles.map((p) => (
              <li key={p.name} className="flex items-center gap-3 rounded-xl px-3 py-3">
                <span className="flex size-5 shrink-0 items-center justify-center"><StatusLight state={p.providers.length ? 'live' : 'idle'} /></span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{p.pool ? `Account pool · ${p.name}` : p.name === 'default' ? 'Default' : p.name}</span>
                  <span className="block text-sm text-pretty text-muted-foreground">{p.providers.length ? p.providers.join(', ') : (p.pool ? 'Add an account below to get started.' : 'No provider connected. Its free models still work.')}</span>
                </span>
                {!p.pool && <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" variant={p.providers.length ? 'ghost' : 'default'} className={p.providers.length ? 'hover:bg-surface-2 dark:hover:bg-surface-2' : undefined}>
                      <LogIn />{p.providers.length ? 'Connect another' : 'Sign in'}<ChevronDown />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-72">
                    {SIGN_INS.map((x) => (
                      <DropdownMenuItem key={x.kind} className="flex-col items-start gap-0" onSelect={() => onConnect(p.name, x.kind)}>
                        <span>{x.label}</span><span className="text-xs text-muted-foreground">{x.hint}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>}
              </li>
            ))}
          </ul>
          <form onSubmit={(e: FormEvent) => { e.preventDefault(); if (name) create.mutate() }} className="flex items-end gap-2">
            <Field className="flex-1">
              <FieldLabel htmlFor="new-oc-profile">New OpenCode profile</FieldLabel>
              <Input id="new-oc-profile" placeholder="work" value={name} maxLength={21} className="h-9"
                onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
            </Field>
            <Button type="submit" variant="outline" className="h-9" disabled={!name || create.isPending}><Plus />Add</Button>
          </form>
          <ErrorAlert error={create.error} />
          <p className="text-sm text-pretty text-muted-foreground">
            Signing in opens a terminal running OpenCode's own sign-in: enter the code it shows on any device, or paste a key. Keys and tokens are saved in your account only, never in DevDash. OpenCode {agent.version}.
          </p>
          <p className="text-sm text-pretty text-muted-foreground">
            DevDash never changes your OpenCode settings: your opencode.json, agents, commands and skills apply here as they are. Already use OpenCode 1 on this server? Its settings work in OpenCode 2, but both keep their data in ~/.local/share/opencode: back that up first, or add a profile here, which keeps a database of its own.
          </p>
          <FinishSignIn />
        </>
      )}
    </Group>
  )
}

/**
 * Sign in with ChatGPT (and other browser sign-ins) returns the browser to an address on this server, which the person's
 * own device can't open: they paste it here and their agent delivers it to the sign-in waiting in the terminal.
 */
function FinishSignIn() {
  const qc = useQueryClient()
  const [url, setUrl] = useState('')
  const finish = useMutation({
    mutationFn: () => unwrap(api.api.claude['signin-callback'].$post({ json: { url } })),
    onSuccess: () => {
      toast.success('Signed in. The terminal tab finishes by itself.')
      setUrl('')
      void qc.invalidateQueries({ queryKey: profilesQuery.queryKey })
    },
  })
  return (
    <form onSubmit={(e: FormEvent) => { e.preventDefault(); if (url.trim()) finish.mutate() }} className="flex flex-col gap-2 rounded-2xl bg-surface px-4 py-3.5">
      <Field>
        <FieldLabel htmlFor="oc-callback">Signed in with a browser, and it ended on a page that won't open?</FieldLabel>
        <FieldDescription>Sign in with ChatGPT sends your browser back to this server (http://127.0.0.1:…). Copy that page's address from the address bar and paste it here.</FieldDescription>
        <div className="flex gap-2">
          <Input id="oc-callback" placeholder="http://127.0.0.1:…/auth/callback?code=…" value={url} className="h-9 font-mono text-xs" spellCheck={false} autoCapitalize="none"
            onChange={(e) => setUrl(e.target.value)} />
          <Button type="submit" variant="outline" className="h-9" disabled={!url.trim() || finish.isPending}>{finish.isPending && <Spinner />}Finish</Button>
        </div>
      </Field>
      <ErrorAlert error={finish.error} />
    </form>
  )
}

/** A settings group: what it is on the left (wide screens), its controls on the right; stacked on phones. No rules between. */
function Group({ title, description, children }: { title: ReactNode; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid gap-3 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-12">
      <div className="min-w-0 lg:pt-1">
        <h2 className="text-base font-semibold tracking-[-0.01em]">{title}</h2>
        {description && <p className="mt-1 text-sm text-pretty text-muted-foreground">{description}</p>}
      </div>
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
    </section>
  )
}

/** A segmented choice: pills on a track one tone off whatever it sits on (here, a surface panel). */
const track = 'rounded-2xl bg-background p-1 data-[size=sm]:rounded-2xl'
const pill = 'rounded-xl'

/** Per profile: Claude Code's own memory (the default) or claude-mem on top of it. */
function MemorySection({ profiles }: { profiles: Profile[] }) {
  return (
    <Group title="Claude Code memory" description="Claude Code remembers through CLAUDE.md files and its own auto memory. claude-mem adds to that: it records what Claude does and brings the relevant parts back in later sessions, searchable across projects. It summarizes in the background with your Claude plan, and new sessions pick the change up.">
      <ul className="flex flex-col gap-0.5 rounded-2xl bg-surface p-1.5">
        {profiles.map((p) => <MemoryRow key={p.name} profile={p} />)}
      </ul>
      {profiles.some((p) => p.memory) && <MemoryHealthRow />}
    </Group>
  )
}

/** The member's claude-mem worker (one per person, shared by their profiles). */
function MemoryHealthRow() {
  const qc = useQueryClient()
  const q = useQuery(memoryQuery)
  const restart = useMutation({
    mutationFn: () => unwrap(api.api.claude.memory.restart.$post()),
    onSuccess: () => { toast.success('claude-mem restarted.'); void qc.invalidateQueries({ queryKey: memoryQuery.queryKey }) },
  })
  if (q.isPending) return <Skeleton className="h-14 rounded-2xl" />
  if (q.error) return <ErrorAlert error={q.error} />
  const h = q.data.health
  const d = describeMemory(h)
  return (
    <div className="flex flex-col gap-2 rounded-2xl bg-surface px-4 py-3.5">
      <div className="flex items-center gap-3">
        <span className="flex size-5 shrink-0 items-center justify-center"><StatusLight state={d.light} /></span>
        <div className="min-w-0 flex-1 text-sm">
          <div className={d.light === 'error' ? 'text-destructive' : undefined}>{d.text}</div>
          {h.version && <div className="text-xs text-muted-foreground">claude-mem <span className="tabular-nums">{h.version}</span></div>}
        </div>
        {h.state !== 'off' && <Button size="sm" variant="ghost" className="hover:bg-surface-2 dark:hover:bg-surface-2" disabled={restart.isPending} onClick={() => restart.mutate()}>
          {restart.isPending ? <Spinner /> : <RotateCw />}Restart
        </Button>}
      </div>
      {d.hint && <p className="pl-8 text-xs text-pretty text-muted-foreground">{d.hint}</p>}
      {h.problems?.map((m) => <p key={m} className="pl-8 text-xs text-pretty text-muted-foreground">{m}</p>)}
      <ErrorAlert error={restart.error} />
    </div>
  )
}

function MemoryRow({ profile: p }: { profile: Profile }) {
  const qc = useQueryClient()
  // A first install can outlast the request; the profile list is polled until it reports claude-mem on.
  const [waiting, setWaiting] = useState(false)
  const save = useMutation({
    mutationFn: (enabled: boolean) => unwrap(api.api.claude.profiles[':name'].memory.$put({ param: { name: p.name }, json: { enabled } })),
    onSuccess: (r, enabled) => {
      if (r.pending) {
        setWaiting(true)
        toast.info('Installing claude-mem. This takes a few minutes the first time; you will get a notification if it fails.')
      } else {
        toast.success(enabled ? `claude-mem is on for ${p.name}. New sessions use it.` : `claude-mem is off for ${p.name}.`)
      }
      void qc.invalidateQueries({ queryKey: profilesQuery.queryKey })
      void qc.invalidateQueries({ queryKey: memoryQuery.queryKey })
    },
  })
  useEffect(() => {
    if (!waiting) return
    if (p.memory) return setWaiting(false)
    const poll = setInterval(() => void qc.invalidateQueries({ queryKey: profilesQuery.queryKey }), 5_000)
    const giveUp = setTimeout(() => setWaiting(false), 5 * 60_000)
    return () => { clearInterval(poll); clearTimeout(giveUp) }
  }, [waiting, p.memory, qc])
  const busy = save.isPending || waiting
  const id = `memory-${p.name}`
  return (
    <li className="flex flex-col gap-3 rounded-xl px-3 py-3 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <div id={id} className="font-medium">{profileName(p)}</div>
        <div className="flex items-center gap-1.5 text-sm text-muted-foreground">{busy && <Spinner className="size-3.5" />}{busy ? 'Working on it…' : p.memory ? 'Claude Code memory and claude-mem' : 'Claude Code memory'}</div>
        <ErrorAlert error={save.error} />
      </div>
      <ToggleGroup type="single" size="sm" spacing={1} aria-labelledby={id} disabled={busy} value={p.memory ? 'mem' : 'builtin'}
        onValueChange={(v) => v && v !== (p.memory ? 'mem' : 'builtin') && save.mutate(v === 'mem')} className={`shrink-0 ${track}`}>
        <ToggleGroupItem value="builtin" className={`px-3 ${pill}`}>Built-in</ToggleGroupItem>
        <ToggleGroupItem value="mem" className={`px-3 ${pill}`}>claude-mem</ToggleGroupItem>
      </ToggleGroup>
    </li>
  )
}

function DefaultsCard({ profiles: claudeProfiles, agents, initial }: { profiles: Profile[]; agents: Agent[]; initial: Defaults }) {
  const qc = useQueryClient()
  const [d, setD] = useState(initial)
  useEffect(() => setD(initial), [initial])
  const save = useMutation({
    scope: { id: 'session-defaults' },
    mutationKey: ['claude', 'save-defaults'],
    mutationFn: (next: Defaults) => unwrap(api.api.claude.defaults.$put({ json: { ...next, harness: harnessOf(next), permission_mode: next.permission_mode as PermissionMode } })),
    onSuccess: ({ defaults }) => {
      if (qc.isMutating({ mutationKey: ['claude', 'save-defaults'] }) === 1) {
        qc.setQueryData(profilesQuery.queryKey, (prev) => prev && { ...prev, defaults })
        toast.success('Defaults saved')
      }
    },
  })
  const set = (patch: Partial<Defaults>) => {
    const next = { ...d, ...patch }
    if (!HARNESS[harnessOf(next)].cli) next.open_in = 'chat'
    setD(next)
    save.mutate(next)
  }
  const harness = harnessOf(d)
  const profiles = harness === 'claude' ? claudeProfiles.map((p) => p.name) : agents.find((a) => a.harness === harness)?.profiles.map((p) => p.name) ?? ['default']
  // The same models a new session offers: Claude Code's with every version, OpenCode's from each provider you connected.
  const offered = useOfferedModels(d.profile, harness, d.model, profiles.includes(d.profile))
  const models: ModelInfo[] = offered?.length ? offered : harness === 'claude' ? FALLBACK_MODELS : [{ value: '', displayName: 'Default', description: HARNESS[harness].defaultModel }]
  const [customModel, setCustomModel] = useState(false)
  const Row = ({ id, label, value, options, onPick, description }: { id: string; label: string; value: string; options: { value: string; label: string }[]; onPick: (v: string) => void; description?: string }) => (
    <Field>
      <FieldLabel id={id}>{label}</FieldLabel>
      <ToggleGroup type="single" spacing={1} aria-labelledby={id} value={value} onValueChange={(v) => v !== undefined && onPick(v)} className={`w-full flex-wrap ${track}`}>
        {options.map((o) => <ToggleGroupItem key={o.value || 'default'} value={o.value} className={`min-w-fit flex-1 ${pill}`}>{o.label}</ToggleGroupItem>)}
      </ToggleGroup>
      {description && <FieldDescription>{description}</FieldDescription>}
    </Field>
  )
  return (
    <Group title="Defaults for new sessions" description="You can change any of these per session.">
      <div className="rounded-2xl bg-surface p-4 md:p-5">
        <FieldGroup>
          <Row id="d-agent" label="Agent" value={harness} onPick={(v) => (setCustomModel(false), set({ harness: v, profile: 'default', model: null, effort: null, permission_mode: HARNESS[harnessOf({ harness: v })].modes.includes(d.permission_mode as PermissionMode) ? d.permission_mode : 'bypassPermissions' }))}
            options={HARNESSES.map((h) => ({ value: h, label: HARNESS[h].label }))} />
          {profiles.length > 1 && <Row id="d-profile" label="Profile" value={d.profile} onPick={(v) => set({ profile: v, effort: null })} options={profiles.map((p) => ({ value: p, label: p === 'default' ? 'Default' : p }))} />}
          <Field>
            <FieldLabel htmlFor="d-model">Model</FieldLabel>
            <ModelField id="d-model" harness={harness} models={models} value={d.model ?? ''} custom={customModel} onCustom={setCustomModel}
              onChange={(v) => setD({ ...d, model: v || null, effort: (v || null) === d.model ? d.effort : null })}
              onCommit={(v) => { if (customModel || (v || null) !== d.model) set({ model: v || null, effort: (v || null) === d.model ? d.effort : null }) }}
              note="New sessions start on this model." />
          </Field>
          {harness === 't3code' && <ThinkingLevelField id="d-effort" levels={effortLevels(models, d.model)} value={d.effort} onChange={(effort) => set({ effort })} />}
          <Row id="d-perm" label="Permissions" value={d.permission_mode} onPick={(v) => set({ permission_mode: v })}
            options={PERMISSION_MODES.filter((p) => HARNESS[harness].modes.includes(p.value)).map((p) => ({ value: p.value, label: p.label }))} description={PERMISSION_MODES.find((p) => p.value === d.permission_mode)?.hint} />
          {HARNESS[harness].cli && <Row id="d-open" label="Open sessions in" value={d.open_in} onPick={(v) => set({ open_in: v as 'chat' | 'cli' })} options={[{ value: 'chat', label: 'Chat' }, { value: 'cli', label: 'CLI' }]} />}
          <ErrorAlert error={save.error} />
        </FieldGroup>
      </div>
    </Group>
  )
}
