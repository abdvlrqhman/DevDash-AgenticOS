import { useState } from 'react'
import { keepPreviousData, queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Download, History, Search, Trash2 } from 'lucide-react'
import { confirmAction } from '@/components/app/confirm'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { toast } from '@/lib/toast'
import { api, unwrap } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ErrorAlert } from '../auth/LoginPage'

// The memory your sessions get (DevDash's own, claude-mem, both or none) and, in Account, what DevDash memory keeps:
// private to you, in your own home on the server, written without any model call.

export const memorySettingsQuery = queryOptions({ queryKey: ['memory', 'settings'], queryFn: () => unwrap(api.api.memory.settings.$get()) })
type Settings = Awaited<ReturnType<typeof memorySettingsQuery.queryFn & {}>>['effective']
type Mode = Settings['mode']
const MODES: { value: Mode; label: string; hint: string }[] = [
  { value: 'devdash', label: 'DevDash', hint: 'On every agent: pins, what each session did, commits and decisions, searchable from any later session. No model calls, nothing to run.' },
  { value: 'claude-mem', label: 'claude-mem', hint: 'claude-mem records in Claude Code sessions, summarizing with your Claude plan in the background. Codex, OpenCode and Antigravity get its read-only search tools, but it records only in Claude Code.' },
  { value: 'both', label: 'Both', hint: 'DevDash memory on every agent, and claude-mem in Claude Code (its read-only search tools on the others).' },
  { value: 'off', label: 'Off', hint: 'No memory tools, no memory rules and no restore after a compaction: nothing spent on memory.' },
]
const track = 'w-full rounded-2xl bg-background p-1'
const pill = 'flex-1 rounded-xl'

/** The choice and DevDash memory's options. In Agent setup and in Account → Memory alike. */
export function MemorySettingsCard() {
  const qc = useQueryClient()
  const q = useQuery(memorySettingsQuery)
  const save = useMutation({
    mutationFn: (json: Settings) => unwrap(api.api.memory.settings.$put({ json })),
    onSuccess: (r, s) => {
      const was = q.data?.effective.mode
      qc.setQueryData(memorySettingsQuery.queryKey, (old: typeof q.data) => (old ? { ...old, saved: r.saved, effective: r.saved } : old))
      toast.success('Memory saved. New sessions use it; running ones when they next start.')
      // Leaving claude-mem: what it kept can come along.
      if (s.mode === 'devdash' && (was === 'claude-mem' || was === 'both') && q.data?.status?.claudeMem.data) toast.info('Your claude-mem memories can come along: Account → Memory → Import from claude-mem.')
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
            {MODES.map((m) => <ToggleGroupItem key={m.value} value={m.value} className={pill}>{m.label}</ToggleGroupItem>)}
          </ToggleGroup>
          <FieldDescription>
            {MODES.find((m) => m.value === s.mode)!.hint}{!q.data.saved && ' (Your default: you haven’t chosen yet.)'} Changing it applies to new sessions, and to running ones when they next start. Nothing stored is deleted when you switch.
          </FieldDescription>
        </Field>
        {s.mode !== 'off' && (
          <Field orientation="horizontal">
            <div className="flex-1">
              <FieldLabel htmlFor="mem-restore">Restore after a compaction</FieldLabel>
              <FieldDescription>When an agent compacts its context, DevDash hands back your own words, the plan, files and pins from the full transcript.</FieldDescription>
            </div>
            <Switch id="mem-restore" checked={s.restore} disabled={save.isPending} onCheckedChange={(v) => set({ restore: v })} />
          </Field>
        )}
        {dd && <>
          <Field orientation="horizontal">
            <div className="flex-1">
              <FieldLabel htmlFor="mem-brief">Brief at session start</FieldLabel>
              <FieldDescription>A new session's first message carries your current pins for that project: a few lines, about 300 tokens at most, and only when there are any.</FieldDescription>
            </div>
            <Switch id="mem-brief" checked={s.brief} disabled={save.isPending} onCheckedChange={(v) => set({ brief: v })} />
          </Field>
          <Field orientation="horizontal">
            <div className="flex-1">
              <FieldLabel htmlFor="mem-cards">Session cards</FieldLabel>
              <FieldDescription>A card per session: what it was about, the files, the plan and the pins, updated as it goes.</FieldDescription>
            </div>
            <Switch id="mem-cards" checked={s.cards} disabled={save.isPending} onCheckedChange={(v) => set({ cards: v })} />
          </Field>
          <Field>
            <FieldLabel id="mem-keep">Keep turns and session cards for</FieldLabel>
            <ToggleGroup type="single" spacing={1} aria-labelledby="mem-keep" value={String(s.retentionDays)} disabled={save.isPending} onValueChange={(v) => v && set({ retentionDays: Number(v) })} className={track}>
              {[30, 90, 180, 365].map((d) => <ToggleGroupItem key={d} value={String(d)} className={pill}>{d === 365 ? 'A year' : `${d} days`}</ToggleGroupItem>)}
            </ToggleGroup>
            <FieldDescription>Your pins, commits and imported memories are kept until you delete them. Pins made in a teammate’s turn go with the turns.</FieldDescription>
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

/** Account → Memory: search, browse, delete; import from claude-mem; read earlier transcripts in once. */
export function MemoryPanel() {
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
  const importCm = useMutation({
    mutationFn: () => unwrap(api.api.memory.import.$post()),
    onSuccess: (r) => { toast.success(`Imported ${r.observations} observations, ${r.summaries} summaries and ${r.prompts} prompts from claude-mem${r.skipped ? ` (${r.skipped} already here or not yours)` : ''}.`); refresh() },
  })
  const backfill = useMutation({
    mutationFn: () => unwrap(api.api.memory.backfill.$post({ json: { days: 90 } })),
    onSuccess: (r) => { toast.info(r.started ? 'Reading your last 90 days of sessions in, one at a time. This page shows when it’s done.' : 'Already reading your sessions in.'); refresh() },
  })
  const b = status?.backfill
  const items = list.data?.items ?? []
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-pretty text-muted-foreground">
        Private to you: it lives in your own home on the server, only your sessions read it, and never in a teammate's turn. It costs nothing: no model reads or writes it.
        {status && ` ${status.stats.total} ${status.stats.total === 1 ? 'memory' : 'memories'} now.`}
      </p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input aria-label="Search your memory" placeholder="Search: a decision, a file, an error…" className="h-9 pl-9" value={q} onChange={(e) => { setQ(e.target.value); setShown(10) }} />
        </div>
      </div>
      <ToggleGroup type="single" spacing={1} aria-label="Kind" value={kind} onValueChange={(v) => { setKind(v ?? ''); setShown(10) }} className="w-full flex-wrap rounded-2xl bg-background p-1 sm:w-fit">
        {KINDS.map((k) => <ToggleGroupItem key={k.value || 'all'} value={k.value} className="rounded-xl px-3">{k.label}</ToggleGroupItem>)}
      </ToggleGroup>
      <ErrorAlert error={list.error ?? remove.error ?? clear.error ?? importCm.error ?? backfill.error} />
      {list.isPending ? <Skeleton className="h-40 rounded-xl" /> : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{q || kind ? 'Nothing matches.' : 'Nothing yet. Your sessions add to it as they work; you can also read your earlier sessions in, below.'}</p>
      ) : (
        <>
          <ul className={cn('flex flex-col divide-y divide-border rounded-xl bg-background', list.isPlaceholderData && 'opacity-60')}>
            {items.slice(0, shown).map((m) => <Row key={m.id} m={m} deleting={remove.isPending} onDelete={() => remove.mutate(m.id)} />)}
          </ul>
          {items.length > shown && <Button size="sm" variant="ghost" className="self-start" onClick={() => setShown((n) => n + 10)}>Show {Math.min(10, items.length - shown)} more</Button>}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {status?.claudeMem.data && (
          <Button size="sm" variant="outline" disabled={importCm.isPending} onClick={() => importCm.mutate()}>{importCm.isPending ? <Spinner /> : <Download />}Import from claude-mem</Button>
        )}
        <Button size="sm" variant="outline" disabled={backfill.isPending || b?.running} onClick={() => backfill.mutate()}>
          {b?.running ? <Spinner /> : <History />}{b?.running ? `Reading sessions in (${b.files} so far)` : 'Read in my last 90 days of sessions'}
        </Button>
        <Button size="sm" variant="ghost" className="text-destructive" disabled={clear.isPending || !status?.stats.total}
          onClick={async () => { if (await confirmAction({ title: 'Delete all your memory?', description: 'Every pin, turn, commit and session card DevDash memory kept for you. Your sessions and their transcripts stay.', action: 'Delete all', destructive: true })) clear.mutate() }}>
          <Trash2 />Delete all
        </Button>
      </div>
      {b && !b.running && b.at && <p className="text-xs text-muted-foreground">{b.error ? `Reading sessions in stopped: ${b.error}` : `Read in ${b.files} sessions (${b.entries} memories).`}</p>}
    </div>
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
