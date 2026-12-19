import { useState } from 'react'
import { keepPreviousData, queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Search, Trash2 } from 'lucide-react'
import { confirmAction } from '@/components/app/confirm'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { toast } from '@/lib/toast'
import { api, unwrap } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ErrorAlert } from '../auth/LoginPage'

// The memory your sessions get (Compacks, claude-mem, both or none) and, in Account, what it keeps: Compacks' pins, and
// the memory before Compacks, read-only. Private to you, in your own home on the server, written without any model call.
// Compacks (github.com/abdvlrqhman/compacks) is Acme's; its mark is public/compacks-mark.svg.

/** Compacks' mark, at the size of the text beside it. */
export const CompacksMark = ({ className }: { className?: string }) => <img src="/compacks-mark.svg" alt="" aria-hidden className={cn('size-4 shrink-0 rounded-[4px]', className)} />

export const memorySettingsQuery = queryOptions({ queryKey: ['memory', 'settings'], queryFn: () => unwrap(api.api.memory.settings.$get()) })
type Settings = Awaited<ReturnType<typeof memorySettingsQuery.queryFn & {}>>['effective']
type Mode = Settings['mode']
const MODES: { value: Mode; label: string; hint: string }[] = [
  // Stored as 'devdash', its name from before Compacks: switching back to the memory before it finds the choice as it was.
  { value: 'devdash', label: 'Compacks', hint: 'Compacks on every agent: after a compaction it hands back what the summary lost (your rules, decisions, dead ends, files, open errors), read from the full transcript, and pins carry over to later sessions of the project. No model calls, nothing to run.' },
  { value: 'claude-mem', label: 'claude-mem', hint: 'claude-mem records in Claude Code sessions, summarizing with your Claude plan in the background. Codex, OpenCode and Antigravity get its read-only search tools, but it records only in Claude Code. Compacks still restores after a compaction, if that stays on.' },
  { value: 'both', label: 'Both', hint: 'Compacks on every agent, and claude-mem in Claude Code (its read-only search tools on the others).' },
  { value: 'off', label: 'Off', hint: 'No memory tools, no memory rules and no restore after a compaction: nothing spent on memory.' },
]
const track = 'w-full rounded-2xl bg-background p-1'
const pill = 'flex-1 rounded-xl'

/** The choice and Compacks' options. In Agent setup and in Account → Memory alike. */
export function MemorySettingsCard() {
  const qc = useQueryClient()
  const q = useQuery(memorySettingsQuery)
  const save = useMutation({
    mutationFn: (json: Settings) => unwrap(api.api.memory.settings.$put({ json })),
    onSuccess: (r) => {
      qc.setQueryData(memorySettingsQuery.queryKey, (old: typeof q.data) => (old ? { ...old, saved: r.saved, effective: r.saved } : old))
      toast.success('Memory saved. New sessions use it; running ones when they next start.')
    },
  })
  if (q.isPending) return <Skeleton className="h-48 rounded-2xl" />
  if (!q.data) return <ErrorAlert error={q.error} />
  const s = q.data.effective
  const set = (patch: Partial<Settings>) => save.mutate({ ...s, ...patch })
  const dd = s.mode === 'devdash' || s.mode === 'both'
  return (
    <div className="rounded-2xl bg-surface p-4 md:p-5">
      <FieldGroup>
        <Field>
          <FieldLabel id="mem-mode">Memory for all your sessions, on every agent</FieldLabel>
          <ToggleGroup type="single" spacing={1} aria-labelledby="mem-mode" value={s.mode} disabled={save.isPending} onValueChange={(v) => v && v !== s.mode && set({ mode: v as Mode })} className={track}>
            {MODES.map((m) => <ToggleGroupItem key={m.value} value={m.value} className={pill}>{m.value === 'devdash' && <CompacksMark />}{m.label}</ToggleGroupItem>)}
          </ToggleGroup>
          <FieldDescription>
            {MODES.find((m) => m.value === s.mode)!.hint}{!q.data.saved && ' (Your default: you haven’t chosen yet.)'} Changing it applies to new sessions, and to running ones when they next start. Nothing stored is deleted when you switch.
          </FieldDescription>
        </Field>
        {s.mode !== 'off' && (
          <Field orientation="horizontal">
            <div className="flex-1">
              <FieldLabel htmlFor="mem-restore">Restore after a compaction</FieldLabel>
              <FieldDescription>When an agent compacts its context, Compacks hands back what its summary left out: your rules and messages, decisions, dead ends, the plan, files, open errors and pins, read from the full transcript.</FieldDescription>
            </div>
            <Switch id="mem-restore" checked={s.restore} disabled={save.isPending} onCheckedChange={(v) => set({ restore: v })} />
          </Field>
        )}
        {dd && <>
          <Field orientation="horizontal">
            <div className="flex-1">
              <FieldLabel htmlFor="mem-brief">Brief at session start</FieldLabel>
              <FieldDescription>A new session's first message carries Compacks' memory of that project: your pins, and what the last session there left open. About 1,500 tokens at most, and only when there is any.</FieldDescription>
            </div>
            <Switch id="mem-brief" checked={s.brief} disabled={save.isPending} onCheckedChange={(v) => set({ brief: v })} />
          </Field>
          <Field>
            <FieldLabel id="mem-keep">Memory before Compacks: keep its turns and session cards for</FieldLabel>
            <ToggleGroup type="single" spacing={1} aria-labelledby="mem-keep" value={String(s.retentionDays)} disabled={save.isPending} onValueChange={(v) => v && set({ retentionDays: Number(v) })} className={track}>
              {[30, 90, 180, 365].map((d) => <ToggleGroupItem key={d} value={String(d)} className={pill}>{d === 365 ? 'A year' : `${d} days`}</ToggleGroupItem>)}
            </ToggleGroup>
            <FieldDescription>Nothing is added to it any more; it stays searchable from your sessions. Its pins, commits and imported memories are kept until you delete them. Pins made in a teammate’s turn go with the turns.</FieldDescription>
          </Field>
        </>}
        <ErrorAlert error={save.error} />
      </FieldGroup>
    </div>
  )
}

const KINDS = [
  { value: '', label: 'All' }, { value: 'pin', label: 'Pins' }, { value: 'turn', label: 'Turns' }, { value: 'commit', label: 'Commits' },
  { value: 'digest', label: 'Sessions' }, { value: 'summary', label: 'Summaries' }, { value: 'import', label: 'Imported' },
] as const
const when = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

type Pin = { id: string; kind: string; text: string; detail: string | null; project: string; scope: 'project' | 'session'; file: string }
const KIND_NAMES: Record<string, string> = { constraint: 'rule', decision: 'decision', dead_end: 'dead end', note: 'note', task: 'task', id: 'identifier' }

/** Account → Memory: Compacks' pins, and the memory before Compacks to search, read and delete. */
export function MemoryPanel() {
  return (
    <div className="flex flex-col gap-6">
      <CompacksPins />
      <EarlierMemory />
    </div>
  )
}

/** Every pin Compacks keeps for you, by project (a session's own last); deleting one retires it as Compacks does. */
function CompacksPins() {
  const qc = useQueryClient()
  const status = useQuery(memorySettingsQuery).data?.status
  const pins = useQuery({ queryKey: ['memory', 'pins'], queryFn: () => unwrap(api.api.memory.pins.$get()) })
  const retire = useMutation({
    mutationFn: (p: Pin) => unwrap(api.api.memory.pins.retire.$post({ json: { id: p.id, file: p.file } })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['memory'] }),
  })
  const [shown, setShown] = useState(10)
  const list = [...(pins.data?.pins ?? [])].sort((a, b) => Number(a.scope === 'session') - Number(b.scope === 'session') || a.project.localeCompare(b.project))
  const c = status?.compacks
  return (
    <section className="flex flex-col gap-3">
      <h3 className="flex items-center gap-2 text-sm font-semibold"><CompacksMark />Compacks</h3>
      <p className="text-sm text-pretty text-muted-foreground">
        Pinned rules, decisions and dead ends your agents keep across compactions and sessions (compacks_pin). A project’s pins reach every later session in it and its worktrees.
        {c && (c.installed ? ` Compacks ${c.version ?? ''}, ${c.pins} ${c.pins === 1 ? 'pin' : 'pins'}.` : c.version ? ` Compacks ${c.version} is older than DevDash needs, so it’s off: an admin updates it on the Server page.` : ' Compacks isn’t installed on this server yet: an admin installs it on the Server page.')}
        {c?.migrated && (c.migrated.project + c.migrated.session > 0) && ` ${c.migrated.project + c.migrated.session} came over from the memory before Compacks.`}
      </p>
      <ErrorAlert error={pins.error ?? retire.error} />
      {pins.isPending ? <Skeleton className="h-24 rounded-xl" /> : list.length === 0 ? (
        <p className="text-sm text-muted-foreground">No pins yet. Your agents pin what must survive as they work; you can also ask one to.</p>
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-border rounded-xl bg-background">
            {list.slice(0, shown).map((p) => (
              <li key={`${p.file}:${p.id}`} className="flex items-start gap-2 px-3 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block text-sm break-words">{p.text}</span>
                  <span className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                    <span className="text-foreground/70">{KIND_NAMES[p.kind] ?? p.kind}</span>
                    <span>{p.project}</span>
                    {p.detail && <span className="break-words">{p.detail}</span>}
                  </span>
                </span>
                <Button size="icon-sm" variant="ghost" aria-label={`Delete pin: ${p.text}`} disabled={retire.isPending} onClick={() => retire.mutate(p)}><Trash2 /></Button>
              </li>
            ))}
          </ul>
          {list.length > shown && <Button size="sm" variant="ghost" className="self-start" onClick={() => setShown((n) => n + 10)}>Show {Math.min(10, list.length - shown)} more</Button>}
        </>
      )}
    </section>
  )
}

/** The memory before Compacks: search, browse, delete. Nothing is added to it any more. */
function EarlierMemory() {
  const qc = useQueryClient()
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('')
  // A short list first: ten rows, more on demand; each row opens to the whole entry.
  const [shown, setShown] = useState(10)
  const status = useQuery(memorySettingsQuery).data?.status
  const list = useQuery({
    queryKey: ['memory', 'list', q, kind],
    queryFn: () => unwrap(api.api.memory.$get({ query: { q: q || undefined, kind: kind || undefined, limit: 50 } })),
    placeholderData: keepPreviousData,
  })
  const refresh = () => void qc.invalidateQueries({ queryKey: ['memory'] })
  const remove = useMutation({ mutationFn: (id: number) => unwrap(api.api.memory[':id'].$delete({ param: { id: String(id) } })), onSuccess: refresh })
  const clear = useMutation({ mutationFn: () => unwrap(api.api.memory.$delete()), onSuccess: (r) => { toast.success(`Deleted ${r.deleted} memories.`); refresh() } })
  const items = list.data?.items ?? []
  if (status && !status.stats.total && !q && !kind) return null
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-sm font-semibold">Memory before Compacks</h3>
      <p className="text-sm text-pretty text-muted-foreground">
        What DevDash kept before Compacks: turns, commits, session cards and pins (its pins came over to Compacks). Compacks searches every agent’s sessions in a project itself, those of worktrees removed since too; this adds commits, session cards and the older sessions it can’t place in a project (Codex, OpenCode and Antigravity sessions from before DevDash recorded their folder). Read-only now; your sessions still search it, never in a teammate’s turn.
        {status && ` ${status.stats.total} ${status.stats.total === 1 ? 'entry' : 'entries'}.`}
      </p>
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input aria-label="Search the memory before Compacks" placeholder="Search: a decision, a file, an error…" className="h-9 pl-9" value={q} onChange={(e) => { setQ(e.target.value); setShown(10) }} />
      </div>
      <ToggleGroup type="single" spacing={1} aria-label="Kind" value={kind} onValueChange={(v) => { setKind(v ?? ''); setShown(10) }} className="w-full flex-wrap rounded-2xl bg-background p-1 sm:w-fit">
        {KINDS.map((k) => <ToggleGroupItem key={k.value || 'all'} value={k.value} className="rounded-xl px-3">{k.label}</ToggleGroupItem>)}
      </ToggleGroup>
      <ErrorAlert error={list.error ?? remove.error ?? clear.error} />
      {list.isPending ? <Skeleton className="h-40 rounded-xl" /> : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing matches.</p>
      ) : (
        <>
          <ul className={cn('flex flex-col divide-y divide-border rounded-xl bg-background', list.isPlaceholderData && 'opacity-60')}>
            {items.slice(0, shown).map((m) => <Row key={m.id} m={m} deleting={remove.isPending} onDelete={() => remove.mutate(m.id)} />)}
          </ul>
          {items.length > shown && <Button size="sm" variant="ghost" className="self-start" onClick={() => setShown((n) => n + 10)}>Show {Math.min(10, items.length - shown)} more</Button>}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="ghost" className="text-destructive" disabled={clear.isPending || !status?.stats.total}
          onClick={async () => { if (await confirmAction({ title: 'Delete all of the memory before Compacks?', description: 'Every turn, commit, session card and pin it kept. Compacks’ pins, your sessions and their transcripts stay.', action: 'Delete all', destructive: true })) clear.mutate() }}>
          <Trash2 />Delete all
        </Button>
      </div>
    </section>
  )
}

type Item = { id: number; type: string; at: number; project?: string | null; sessionTitle?: string | null; superseded?: boolean; teammate?: boolean; title: string; snippet?: string | null }

/** One memory: a line (what, when, where) until opened; opened, the whole entry, fetched then. */
function Row({ m, deleting, onDelete }: { m: Item; deleting: boolean; onDelete: () => void }) {
  const [open, setOpen] = useState(false)
  const full = useQuery({ queryKey: ['memory', 'item', m.id], queryFn: () => unwrap(api.api.memory[':id'].$get({ param: { id: String(m.id) } })), enabled: open, staleTime: 60_000 })
  return (
    <li className="flex items-start gap-1 px-1.5 py-1">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex min-w-0 flex-1 items-start gap-2 rounded-lg px-1.5 py-1.5 text-start hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        <ChevronRight className={cn('mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <span className="min-w-0 flex-1">
          <span className={cn('block text-sm font-medium break-words', !open && 'truncate', m.superseded && 'text-muted-foreground line-through')}>{m.title}</span>
          <span className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
            <span className="text-foreground/70">{m.type}</span>
            <span>{when(m.at)}</span>
            {m.project && <span>{m.project}</span>}
            {open && m.sessionTitle && <span className="break-words">“{m.sessionTitle}”</span>}
            {m.superseded && <span>replaced</span>}
            {m.teammate && <span>in a teammate's turn</span>}
          </span>
          {open && (
            full.isPending ? <Skeleton className="mt-2 h-12" />
              : <span className="mt-2 block text-sm whitespace-pre-wrap break-words text-muted-foreground">{full.data?.text ?? m.snippet ?? ''}</span>
          )}
        </span>
      </button>
      <Button size="icon-sm" variant="ghost" className="mt-1" aria-label={`Delete memory ${m.id}`} disabled={deleting} onClick={onDelete}><Trash2 /></Button>
    </li>
  )
}
