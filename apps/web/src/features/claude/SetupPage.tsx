import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { ChevronDown, LogIn, Plus, RotateCw, Trash2 } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { toast } from '@/lib/toast'
import { confirmAction } from '@/components/app/confirm'
import { StatusLight } from '@/components/app/brand'
import { PageBody, PageHeader } from '@/components/app/page'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { api, unwrap } from '@/lib/api'
import { ErrorAlert } from '../auth/LoginPage'
import { commandsQuery, EFFORTS, FALLBACK_MODELS, PERMISSION_MODES, profilesQuery, type PermissionMode } from './data'
import { describeMemory, memoryQuery } from './memory'
import { MemorySettingsCard } from '../account/Memory'
import { HARNESS, harnessOf, modeHint, offeredHarnesses } from './harness'
import { AGENT_NAME } from '../assistant/store'
import { ModelField } from './ModelChoices'
import { AgentUpdateNotice } from './AgentUpdate'
import { effortNote, levelsFor, type ModelInfo } from './models'

type Profile = { name: string; loggedIn: boolean; authMethod: string | null; email: string | null; plan: string | null; memory: boolean }
type Defaults = { harness: string; profile: string; model: string | null; effort: string | null; permission_mode: string; open_in: 'chat' | 'cli' }
/**
 * Another coding agent on this server, as the member's agent sees it (apps/agent/src/harness.ts). `blocked`: Google
 * refused this server's location when Antigravity last started (its own log says so, and the country it detected).
 */
type Agent = {
  harness: string; installed: boolean; version: string | null; profiles: { name: string; providers: string[] }[]; blocked?: { country: string | null; at: string } | null
  /** Whether its own sandbox runs commands on this server (Codex). */
  sandbox?: boolean | null
}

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
  const login = (p: string) => navigate({ to: '/terminal', search: { open: `login-${p}` } })

  return (
    <>
      <PageHeader title="Agent setup" back="/sessions" />
      <PageBody className="gap-12 py-8 md:py-12">
        <AgentUpdateNotice />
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
        <Group title="Memory" description="What all your sessions remember from earlier ones, on every agent: DevDash's own memory, claude-mem, both, or none. Your memories are in Account → Memory.">
          <MemorySettingsCard />
        </Group>
        {!q.isPending && profiles.length > 0 && <MemorySection profiles={profiles} />}
        {q.data && <OpenCodeSection agent={(q.data.agents as Agent[]).find((a) => a.harness === 'opencode')} onConnect={(p, kind) => navigate({ to: '/terminal', search: { open: `oc-${kind}-${p}` } })} />}
        {q.data && <CodexSection agent={(q.data.agents as Agent[]).find((a) => a.harness === 'codex')} opened={q.data.opened} onConnect={(p, kind) => navigate({ to: '/terminal', search: { open: `cx-${kind}-${p}` } })} />}
        {q.data && <AntigravitySection agent={(q.data.agents as Agent[]).find((a) => a.harness === 'antigravity')} opened={q.data.opened} onSignIn={() => navigate({ to: '/terminal', search: { open: 'agy-login-default' } })} />}
        {q.data && <DefaultsCard profiles={profiles} agents={q.data.agents as Agent[]} initial={q.data.defaults} />}
        {q.data && <DelegationCard agents={q.data.agents as Agent[]} opened={q.data.opened} />}
      </PageBody>
    </>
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
                  <span className="block truncate font-medium">{p.name === 'default' ? 'Default' : p.name}</span>
                  <span className="block text-sm text-pretty text-muted-foreground">{p.providers.length ? p.providers.join(', ') : 'No provider connected. Its free models still work.'}</span>
                </span>
                <DropdownMenu>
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
                </DropdownMenu>
                {p.name !== 'default' && <RemoveProfile harness="opencode" name={p.name} />}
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

/** Codex's sign-ins (agent codex.ts SIGN_INS): a ChatGPT account by a code or in a browser, or an API key. */
const CODEX_SIGN_INS = [
  { kind: 'device', label: 'ChatGPT account', hint: 'Your ChatGPT plan: enter a code on any device' },
  { kind: 'chatgpt', label: 'ChatGPT in a browser', hint: 'If codes are off for your account: sign in, then paste the last address below' },
  { kind: 'key', label: 'OpenAI API key', hint: 'Paste a key; it stays hidden and goes straight to Codex' },
] as const

/** Codex: whether it's installed, and per profile whether it's signed in (its login stays in the member's account). */
function CodexSection({ agent, opened, onConnect }: { agent: Agent | undefined; opened: string[]; onConnect: (profile: string, kind: string) => void }) {
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const create = useMutation({
    mutationFn: () => unwrap(api.api.claude.profiles.$post({ json: { name, harness: 'codex' } })),
    onSuccess: () => {
      toast.success(`Codex profile ${name} added`)
      setName('')
      void qc.invalidateQueries({ queryKey: profilesQuery.queryKey })
    },
  })
  return (
    <Group title="Codex profiles" description="Codex is OpenAI's coding agent, on your ChatGPT plan or an OpenAI API key. Each profile is its own Codex home: its own sign-in, settings and sessions. Pick Codex as the agent when you start a session.">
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
                  <span className="block truncate font-medium">{p.name === 'default' ? 'Default' : p.name}</span>
                  <span className="block text-sm text-pretty text-muted-foreground">{p.providers.length ? `Signed in with ${p.providers.join(', ')}` : 'Not signed in. Sessions can’t start with it yet.'}</span>
                </span>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" variant={p.providers.length ? 'ghost' : 'default'} className={p.providers.length ? 'hover:bg-surface-2 dark:hover:bg-surface-2' : undefined}>
                      <LogIn />{p.providers.length ? 'Sign in again' : 'Sign in'}<ChevronDown />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-72">
                    {CODEX_SIGN_INS.map((x) => (
                      <DropdownMenuItem key={x.kind} className="flex-col items-start gap-0" onSelect={() => onConnect(p.name, x.kind)}>
                        <span>{x.label}</span><span className="text-xs text-muted-foreground">{x.hint}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
                {p.name !== 'default' && <RemoveProfile harness="codex" name={p.name} />}
              </li>
            ))}
          </ul>
          <form onSubmit={(e: FormEvent) => { e.preventDefault(); if (name) create.mutate() }} className="flex items-end gap-2">
            <Field className="flex-1">
              <FieldLabel htmlFor="new-cx-profile">New Codex profile</FieldLabel>
              <Input id="new-cx-profile" placeholder="work" value={name} maxLength={21} className="h-9"
                onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
            </Field>
            <Button type="submit" variant="outline" className="h-9" disabled={!name || create.isPending}><Plus />Add</Button>
          </form>
          <ErrorAlert error={create.error} />
          <p className="text-sm text-pretty text-muted-foreground">
            Signing in opens a terminal running Codex's own sign-in. Its login is saved in your account only, never in DevDash. Codex {agent.version}.
          </p>
          <p className="text-sm text-pretty text-muted-foreground">
            Codex asks before every edit and before a command leaves its sandbox, except in Bypass. Your ~/.codex settings, AGENTS.md and Codex skills apply as they are, and so do a project's own .codex/ settings, rules and hooks: its rules can let commands run without asking, as a project's Claude Code allow rules can. The Skills page manages Claude Code's and OpenCode's.
          </p>
          {agent.sandbox === false && (
            <p className="text-sm text-pretty text-muted-foreground">
              Codex's sandbox can't run commands on this server, so every command asks before it runs, and in Plan none can. On Ubuntu 24.04 it needs the AppArmor profile DevDash's deploy loads: an admin can check that it loaded.
            </p>
          )}
          <FinishSignIn id="cx-callback" />
          <OpenSwitch harness="codex" opened={opened} />
        </>
      )}
    </Group>
  )
}

const blockedNote = (b: NonNullable<Agent['blocked']>) => {
  const when = new Date(b.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  return `Google blocks Antigravity at this server's location (${b.country ? `it placed the server in ${b.country} ` : ''}when Antigravity last started, ${when}). `
    + "Its sessions can't get an answer until an admin routes the server's traffic to Google through a supported country, or gets Google's location for its address corrected. Signing in again doesn't change it."
}

/**
 * Antigravity (Google's agy): installed or not, and whether the member signed in (one Google account each: its sign-in
 * has no profiles). Its tokens stay in their account; DevDash only asks `agy login --status`.
 */
function AntigravitySection({ agent, opened, onSignIn }: { agent: Agent | undefined; opened: string[]; onSignIn: () => void }) {
  const signedIn = !!agent?.profiles[0]?.providers.length
  return (
    <Group title="Antigravity" description="Google's coding agent (its CLI, agy), on your own Google account. Pick Antigravity as the agent when you start a session. Its sessions run in Chat.">
      {!agent?.installed ? (
        <div className="flex items-center gap-3 rounded-2xl bg-surface px-4 py-3.5 text-sm">
          <span className="flex size-5 shrink-0 items-center justify-center"><StatusLight state="idle" /></span>
          <span className="min-w-0 flex-1"><span className="block font-medium">Not installed</span><span className="block text-muted-foreground">An admin can install it from the Server page.</span></span>
        </div>
      ) : (
        <>
          <div className="flex items-center gap-3 rounded-2xl bg-surface px-4 py-3.5">
            <span className="flex size-5 shrink-0 items-center justify-center"><StatusLight state={signedIn ? 'live' : 'idle'} /></span>
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{signedIn ? 'Signed in' : 'Not signed in'}</span>
              <span className="block text-sm text-pretty text-muted-foreground">{signedIn ? 'With your Google account.' : 'Sessions can’t start with it yet.'}</span>
            </span>
            <Button size="sm" variant={signedIn ? 'ghost' : 'default'} className={signedIn ? 'hover:bg-surface-2 dark:hover:bg-surface-2' : undefined} onClick={onSignIn}>
              <LogIn />{signedIn ? 'Sign in again' : 'Sign in'}
            </Button>
          </div>
          {agent.blocked && <ErrorAlert error={blockedNote(agent.blocked)} />}
          <p className="text-sm text-pretty text-muted-foreground">
            Signing in opens a terminal running Antigravity's own sign-in: open the link it prints on any device, approve, and paste the code back. Its tokens stay in your account (your keyring, or ~/.gemini), never in DevDash. Antigravity {agent.version}.
          </p>
          <p className="text-sm text-pretty text-muted-foreground">
            DevDash never changes your Antigravity settings: your settings.json, rules, skills and MCP servers apply here as they are, and DevDash adds its own rules and tools to each session. Google's terms allow running it through a tool like DevDash on your own account, not sharing your plan with others.
          </p>
          <OpenSwitch harness="antigravity" opened={opened} />
        </>
      )}
    </Group>
  )
}

/**
 * Retires an OpenCode or Codex profile they added: first what still uses it (the server refuses while anything does),
 * then what happens to its sessions and sign-ins. Its folder is archived, not deleted.
 */
function RemoveProfile({ harness, name }: { harness: 'opencode' | 'codex'; name: string }) {
  const qc = useQueryClient()
  const label = HARNESS[harness].label
  const home = harness === 'opencode' ? '~/.opencode-profiles' : '~/.codex-profiles'
  const remove = useMutation({
    mutationFn: async () => {
      const use = await unwrap(api.api.claude.profiles[':name'].use.$get({ param: { name }, query: { harness } }))
      if (use.blockers.length) {
        await confirmAction({ title: `${name} is still in use`, action: 'OK', description: `Change these first, then remove it: ${use.blockers.join('; ')}.` })
        return false
      }
      const ok = await confirmAction({
        title: `Remove the ${label} profile ${name}?`, action: 'Remove', destructive: true,
        description: `${use.sessions ? `Its ${use.sessions} session${use.sessions === 1 ? '' : 's'} stay in your lists and can still be read, but can't go on unless you restore it. ` : ''}`
          + `Its ${harness === 'opencode' ? 'provider sign-ins and session data' : 'sign-in, settings and session data'} move to ${home}-archive in your home folder, not deleted: moving that folder back as ${home}/${name} restores it. `
          + `Your default profile, your other profiles and your ${label} settings stay as they are.`,
      })
      if (ok) await unwrap(api.api.claude.profiles[':name'].$delete({ param: { name }, query: { harness } }))
      return ok
    },
    onSuccess: (done) => {
      if (!done) return
      toast.success(`${label} profile ${name} removed`)
      void qc.invalidateQueries({ queryKey: profilesQuery.queryKey }) // Agent setup and the New session picker
    },
    onError: (e) => toast.error(e.message),
  })
  return (
    <Button size="icon" variant="ghost" aria-label={`Remove profile ${name}`} title="Remove profile" disabled={remove.isPending} onClick={() => remove.mutate()}>
      <Trash2 />
    </Button>
  )
}

/**
 * "Let teammates and automations use my Codex (Antigravity) sessions": off by default, when only the member drives them,
 * by hand. The server's gates read it (claude/service.ts ownerOnly).
 */
function OpenSwitch({ harness, opened }: { harness: 'codex' | 'antigravity'; opened: string[] }) {
  const qc = useQueryClient()
  const name = HARNESS[harness].label
  const save = useMutation({
    mutationFn: (open: boolean) => unwrap(api.api.claude.agents[':harness'].open.$put({ param: { harness }, json: { open } })),
    onSuccess: (_r, open) => {
      toast.success(open ? `Teammates and automations can use your ${name} sessions.` : `Only you drive your ${name} sessions again.`)
      void qc.invalidateQueries({ queryKey: profilesQuery.queryKey })
    },
  })
  return (
    <div className="flex flex-col gap-3 rounded-2xl bg-surface p-4 md:p-5">
      <Field orientation="horizontal">
        <div className="flex-1">
          <FieldLabel htmlFor={`open-${harness}`}>Let teammates and automations use my {name} sessions</FieldLabel>
          <FieldDescription>
            Off: only you drive them, by hand (and {AGENT_NAME}, in its own chat, if you pick {name} for it there), and teammates only watch. On: you can let teammates send in them, {AGENT_NAME} can
            start, follow and reply in them, autopilot tends them by your rules, team roles can run on {name}, delegations to it
            follow your choice under Delegation, and DevDash's small jobs can use it.
          </FieldDescription>
        </div>
        <Switch id={`open-${harness}`} checked={opened.includes(harness)} disabled={save.isPending} onCheckedChange={(v) => save.mutate(v)} />
      </Field>
      <p className="rounded-xl border border-attention/50 bg-attention-soft px-3 py-2 text-xs text-pretty text-attention-foreground">{HARNESS[harness].openCaution}</p>
      <ErrorAlert error={save.error} />
    </div>
  )
}

/**
 * Sign in with ChatGPT (and other browser sign-ins) returns the browser to an address on this server, which the person's
 * own device can't open: they paste it here and their agent delivers it to the sign-in waiting in the terminal.
 */
function FinishSignIn({ id = 'oc-callback' }: { id?: string }) {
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
        <FieldLabel htmlFor={id}>Signed in with a browser, and it ended on a page that won't open?</FieldLabel>
        <FieldDescription>Sign in with ChatGPT sends your browser back to this server (http://127.0.0.1:…). Copy that page's address from the address bar and paste it here.</FieldDescription>
        <div className="flex gap-2">
          <Input id={id} placeholder="http://127.0.0.1:…/auth/callback?code=…" value={url} className="h-9 font-mono text-xs" spellCheck={false} autoCapitalize="none"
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
    <Group title="claude-mem install" description="Installs claude-mem in a Claude Code profile (Claude Code's own CLAUDE.md and auto memory stay either way). Whether sessions use it follows Memory above: with DevDash or Off chosen there, it stays installed but isn't loaded. It summarizes in the background with your Claude plan.">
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
    mutationFn: (next: Defaults) => unwrap(api.api.claude.defaults.$put({ json: { ...next, harness: harnessOf(next), permission_mode: next.permission_mode as PermissionMode } })),
    onSuccess: () => {
      toast.success('Defaults saved')
      void qc.invalidateQueries({ queryKey: profilesQuery.queryKey })
    },
  })
  const set = (patch: Partial<Defaults>) => {
    const next = { ...d, ...patch }
    setD(next)
    save.mutate(next)
  }
  const harness = harnessOf(d)
  const profiles = harness === 'claude' ? claudeProfiles.map((p) => p.name) : agents.find((a) => a.harness === harness)?.profiles.map((p) => p.name) ?? ['default']
  // The same models a new session offers: Claude Code's with every version, OpenCode's from each provider you connected.
  const listed = useQuery({ ...commandsQuery(d.profile, harness), enabled: profiles.includes(d.profile) })
  const offered = listed.data?.models as ModelInfo[] | undefined
  const models: ModelInfo[] = offered?.length ? offered : harness === 'claude' ? FALLBACK_MODELS : [{ value: '', displayName: 'Default', description: `${HARNESS[harness].label}'s own default` }]
  const [customModel, setCustomModel] = useState(false)
  // Effort goes with the agent, profile and model: Auto, or a level this model has (Codex's "persistent" too).
  const levelsOf = (model: string | null) => levelsFor(harness, models, model, EFFORTS)
  const levels = levelsOf(d.model)
  const keepEffort = (model: string | null) => (d.effort && levelsOf(model)?.includes(d.effort) ? d.effort : null)
  useEffect(() => {
    if (listed.isSuccess && d.effort && levels && !levels.includes(d.effort)) set({ effort: null })
  }, [listed.isSuccess, d.effort, levels?.join()]) // eslint-disable-line react-hooks/exhaustive-deps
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
            options={offeredHarnesses(agents, harness).map((h) => ({ value: h, label: HARNESS[h].label }))} />
          {profiles.length > 1 && <Row id="d-profile" label="Profile" value={d.profile} onPick={(v) => set({ profile: v, effort: null })} options={profiles.map((p) => ({ value: p, label: p === 'default' ? 'Default' : p }))} />}
          <Field>
            <FieldLabel htmlFor="d-model">Model</FieldLabel>
            <ModelField id="d-model" harness={harness} models={models} value={d.model ?? ''} custom={customModel} onCustom={setCustomModel}
              onChange={(v) => setD({ ...d, model: v || null })} onCommit={(v) => (v || null) !== initial.model && set({ model: v || null, effort: keepEffort(v || null) })}
              note="New sessions start on this model." />
          </Field>
          <Row id="d-effort" label="Effort" value={d.effort ?? ''} onPick={(v) => set({ effort: v || null })}
            options={[{ value: '', label: 'Auto' }, ...[...(levels ?? []), ...(d.effort && !levels?.includes(d.effort) ? [d.effort] : [])].map((e) => ({ value: e, label: e.charAt(0).toUpperCase() + e.slice(1) }))]}
            description={effortNote(levels, HARNESS[harness].label) ?? 'New sessions on this model start at this level, from their first message.'} />
          <Row id="d-perm" label="Permissions" value={d.permission_mode} onPick={(v) => set({ permission_mode: v })}
            options={PERMISSION_MODES.filter((p) => HARNESS[harness].modes.includes(p.value)).map((p) => ({ value: p.value, label: p.label }))} description={modeHint(harness, PERMISSION_MODES.find((p) => p.value === d.permission_mode))} />
          {HARNESS[harness].cli ? <Row id="d-open" label="Open sessions in" value={d.open_in} onPick={(v) => set({ open_in: v as 'chat' | 'cli' })} options={[{ value: 'chat', label: 'Chat' }, { value: 'cli', label: 'CLI' }]} />
            : <p className="text-sm text-muted-foreground">{HARNESS[harness].noCli}</p>}
          <ErrorAlert error={save.error} />
        </FieldGroup>
      </div>
    </Group>
  )
}

type DelegationSettings = { enabled: boolean; targets: string[]; hints: string; ask: boolean; maxDepth: number; maxRunning: number; maxChildren: number }
const delegationSettingsQuery = { queryKey: ['delegation', 'settings'], queryFn: () => unwrap(api.api.delegation.settings.$get()) }
// The most each limit goes to (the server's LIMITS).
const DELEGATION_LIMITS = [
  { key: 'maxDepth', label: 'Levels', hint: 'A delegated session may delegate again, up to this many levels.', max: 3 },
  { key: 'maxRunning', label: 'Running at once', hint: 'Delegated sessions working at the same time, across all your sessions.', max: 10 },
  { key: 'maxChildren', label: 'Per session', hint: 'Tasks one session may hand out in all.', max: 20 },
] as const

/** Agent-to-agent delegation: whether agents may hand tasks to each other, to which, how, and within what limits. */
function DelegationCard({ agents, opened }: { agents: Agent[]; opened: string[] }) {
  const qc = useQueryClient()
  const q = useQuery(delegationSettingsQuery)
  const [hints, setHints] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: (json: DelegationSettings) => unwrap(api.api.delegation.settings.$put({ json })),
    // Keeps `ready`, which only the GET reports.
    onSuccess: (r) => { qc.setQueryData(delegationSettingsQuery.queryKey, (old: typeof q.data) => (old ? { ...old, ...r } : old)); toast.success('Delegation settings saved') },
  })
  if (q.isPending) return <Skeleton className="h-40 rounded-2xl" />
  if (!q.data) return <ErrorAlert error={q.error} />
  const d = q.data.settings
  const set = (patch: Partial<DelegationSettings>) => save.mutate({ ...d, ...patch })
  const targets = offeredHarnesses(agents)
  // Delegating hands work to another agent: offered once two are ready (the server checks it too). Already on: it can go off.
  const offered = d.enabled || q.data.ready >= 2
  return (
    <Group title="Delegation" description={<>Your agents can hand a task to another agent of yours: it runs as its own session, and its report comes back to the session that asked. You can also type <code>@codex</code> (or another agent's name) and a task at the start of any of your messages.</>}>
      <div className="rounded-2xl bg-surface p-4 md:p-5">
        <FieldGroup>
          <Field orientation="horizontal">
            <div className="flex-1">
              <FieldLabel htmlFor="dl-on">Agents can delegate</FieldLabel>
              <FieldDescription>
                {offered
                  ? 'Off by default. Off: no agent hands tasks to another, and @agent is an ordinary message.'
                  : `Delegating needs another agent to hand work to, so this is offered once at least two of your agents are ready: installed and signed in, Claude Code included. ${q.data.ready === 1 ? 'One is ready now.' : 'None is ready now.'}`}
              </FieldDescription>
            </div>
            {offered && <Switch id="dl-on" checked={d.enabled} disabled={save.isPending} onCheckedChange={(v) => set({ enabled: v })} />}
          </Field>
          {d.enabled && <>
            <Field>
              <FieldLabel id="dl-ask">Before each delegation</FieldLabel>
              <ToggleGroup type="single" spacing={1} aria-labelledby="dl-ask" value={d.ask ? 'ask' : 'auto'} onValueChange={(v) => v && set({ ask: v === 'ask' })} className={`w-full ${track}`}>
                <ToggleGroupItem value="ask" className={`flex-1 ${pill}`}>Ask me</ToggleGroupItem>
                <ToggleGroupItem value="auto" className={`flex-1 ${pill}`}>Start it</ToggleGroupItem>
              </ToggleGroup>
              <FieldDescription>Asking shows Allow and Deny in the session that wants to delegate. Start it hands tasks over at once, to Codex and Antigravity too: they're your own sessions on your own agents. Your own @agent never asks.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel>Agents that can take tasks</FieldLabel>
              {targets.map((h) => (
                <label key={h} className="flex items-center gap-2 text-sm">
                  <Checkbox checked={d.targets.includes(h)} disabled={save.isPending}
                    onCheckedChange={(v) => set({ targets: v ? [...d.targets, h] : d.targets.filter((x) => x !== h) })} />
                  {HARNESS[h].label}
                </label>
              ))}
              {targets.some((h) => HARNESS[h].ownerOnly && !opened.includes(h)) && <FieldDescription>
                {targets.filter((h) => HARNESS[h].ownerOnly && !opened.includes(h)).map((h) => HARNESS[h].label).join(' and ')} always
                ask you first, even when delegations start right away, unless you let teammates and automations use them (above).
              </FieldDescription>}
            </Field>
            <Field>
              <FieldLabel htmlFor="dl-hints">Routing hints</FieldLabel>
              <Textarea id="dl-hints" rows={3} maxLength={2000} placeholder="Reviews go to Codex; UI work to Claude Code." value={hints ?? d.hints}
                onChange={(e) => setHints(e.target.value)} onBlur={() => { if (hints !== null && hints !== d.hints) set({ hints }); setHints(null) }} />
              <FieldDescription>Every session that can delegate gets these with its rules, so agents know when to hand off and to whom.</FieldDescription>
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              {DELEGATION_LIMITS.map((l) => (
                <Field key={l.key}>
                  <FieldLabel htmlFor={`dl-${l.key}`}>{l.label}</FieldLabel>
                  <Input id={`dl-${l.key}`} type="number" min={1} max={l.max} defaultValue={d[l.key]} key={`${l.key}-${d[l.key]}`} className="h-9"
                    onBlur={(e) => { const v = Math.min(l.max, Math.max(1, Math.round(Number(e.target.value)) || 1)); if (v !== d[l.key]) set({ [l.key]: v }) }} />
                  <FieldDescription>{l.hint} Up to {l.max}.</FieldDescription>
                </Field>
              ))}
            </div>
          </>}
          <ErrorAlert error={save.error} />
        </FieldGroup>
      </div>
    </Group>
  )
}
