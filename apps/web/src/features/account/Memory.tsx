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

// The memory your sessions get (Compacks, claude-mem, both or none) and, in Account, what it keeps: one memory, Compacks'
// pins and archive (where the memory before Compacks went). Private to you, in your own home on the server, written
// without any model call.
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
        </>}
        <ErrorAlert error={save.error} />
      </FieldGroup>
    </div>
  )
}

const KIND_NAMES: Record<string, string> = {
  constraint: 'Rules', decision: 'Decisions', dead_end: 'Dead ends', note: 'Notes', task: 'Tasks', id: 'Identifiers',
  turn: 'Turns', commit: 'Commits', digest: 'Session cards', summary: 'Summaries', import: 'Imported',
}
const KIND_NAME: Record<string, string> = {
  constraint: 'rule', decision: 'decision', dead_end: 'dead end', note: 'note', task: 'task', id: 'identifier',
  turn: 'turn', commit: 'commit', digest: 'session card', summary: 'summary', import: 'imported',
}
const when = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

type Item = { id: string; source: 'pin' | 'archive'; kind: string; text: string; snippet: string | null; at: number | null; project: string; file: string }

/**
 * Account → Memory: your one memory, Compacks. Pins (rules, decisions, dead ends your agents keep) and the archive (what
 * DevDash kept before Compacks: turns, commits, session cards), in one list to search, open and delete.
 */
export function MemoryPanel() {
  const qc = useQueryClient()
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('')
  // A short list first: ten rows, more on demand; each row opens to the whole entry.
  const [shown, setShown] = useState(10)
  const c = useQuery(memorySettingsQuery).data?.status?.compacks
  const list = useQuery({
    queryKey: ['memory', 'list', q, kind],
    queryFn: () => unwrap(api.api.memory.$get({ query: { q: q || undefined, kind: kind || undefined, limit: 100 } })),
    placeholderData: keepPreviousData,
  })
  const refresh = () => void qc.invalidateQueries({ queryKey: ['memory'] })
  const remove = useMutation({ mutationFn: (m: Item) => unwrap(api.api.memory.delete.$post({ json: { id: m.id, file: m.file } })), onSuccess: refresh })
  const clear = useMutation({ mutationFn: () => unwrap(api.api.memory.$delete()), onSuccess: (r) => { toast.success(`Deleted ${r.deleted} memories.`); refresh() } })
  const items = list.data?.items ?? []
  const kinds = Object.entries(c?.kinds ?? {}).sort((a, b) => b[1] - a[1])
  const pins = c?.pins ?? 0
  const total = pins + (c?.archive ?? 0)
  const moved = c?.archived?.moved ?? 0
  return (
    <section className="flex flex-col gap-3">
      <h3 className="flex items-center gap-2 text-sm font-semibold"><CompacksMark />Compacks</h3>
      <p className="text-sm text-pretty text-muted-foreground">
        Your memory, one place. Pins are the rules, decisions and dead ends your agents keep across compactions and sessions (compacks_pin); a project’s pins reach every later session in it and its worktrees. The archive is what DevDash kept before Compacks (turns, commits, session cards): your sessions find it when they search earlier sessions of the project, never in a teammate’s turn, and it is never added to their context unasked.
        {c && (c.installed ? ` Compacks ${c.version ?? ''}, ${total} ${total === 1 ? 'entry' : 'entries'}.` : c.version ? ` Compacks ${c.version} is older than DevDash needs, so it’s off: an admin updates it on the Server page.` : ' Compacks isn’t installed on this server yet: an admin installs it on the Server page.')}
        {c?.archived && moved > 0 && ` ${moved} came over from the memory before Compacks${c.archived.failed ? ` (${c.archived.failed} still to come)` : ''}.`}
      </p>
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input aria-label="Search your memory" placeholder="Search: a decision, a file, an error…" className="h-9 pl-9" value={q} onChange={(e) => { setQ(e.target.value); setShown(10) }} />
      </div>
      {kinds.length > 1 && (
        <ToggleGroup type="single" spacing={1} aria-label="Kind" value={kind} onValueChange={(v) => { setKind(v ?? ''); setShown(10) }} className="w-full flex-wrap rounded-2xl bg-background p-1 sm:w-fit">
          <ToggleGroupItem value="" className="rounded-xl px-3">All</ToggleGroupItem>
          {kinds.map(([k]) => <ToggleGroupItem key={k} value={k} className="rounded-xl px-3">{KIND_NAMES[k] ?? k}</ToggleGroupItem>)}
        </ToggleGroup>
      )}
      <ErrorAlert error={list.error ?? remove.error ?? clear.error} />
      {list.isPending ? <Skeleton className="h-40 rounded-xl" /> : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{q || kind ? 'Nothing matches.' : 'Nothing yet. Your agents pin what must survive as they work; you can also ask one to.'}</p>
      ) : (
        <>
          <ul className={cn('flex flex-col divide-y divide-border rounded-xl bg-background', list.isPlaceholderData && 'opacity-60')}>
            {items.slice(0, shown).map((m) => <Row key={`${m.file}:${m.id}`} m={m} deleting={remove.isPending} onDelete={() => remove.mutate(m)} />)}
          </ul>
          {items.length > shown && <Button size="sm" variant="ghost" className="self-start" onClick={() => setShown((n) => n + 10)}>Show {Math.min(10, items.length - shown)} more</Button>}
          {list.data && list.data.total > items.length && items.length <= shown && <p className="text-xs text-muted-foreground">{list.data.total - items.length} more: search or pick a kind to narrow it down.</p>}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="ghost" className="text-destructive" disabled={clear.isPending || !total}
          onClick={async () => { if (await confirmAction({ title: 'Delete all of your memory?', description: `Every pin (${pins}) and every archive entry (${total - pins}), in every project. Your sessions and their transcripts stay.`, action: 'Delete all', destructive: true })) clear.mutate() }}>
          <Trash2 />Delete all
        </Button>
      </div>
    </section>
  )
}

/** One memory: a line (what, when, where) until opened; opened, the whole entry, fetched then. */
function Row({ m, deleting, onDelete }: { m: Item; deleting: boolean; onDelete: () => void }) {
  const [open, setOpen] = useState(false)
  const full = useQuery({ queryKey: ['memory', 'entry', m.file, m.id], queryFn: () => unwrap(api.api.memory.entry.$get({ query: { id: m.id, file: m.file } })), enabled: open, staleTime: 60_000 })
  return (
    <li className="flex items-start gap-1 px-1.5 py-1">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex min-w-0 flex-1 items-start gap-2 rounded-lg px-1.5 py-1.5 text-start hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        <ChevronRight className={cn('mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <span className="min-w-0 flex-1">
          <span className={cn('block text-sm break-words', !open && 'truncate')}>{m.text}</span>
          <span className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
            <span className="text-foreground/70">{m.source === 'pin' ? `${KIND_NAME[m.kind] ?? m.kind} · pin` : KIND_NAME[m.kind] ?? m.kind}</span>
            {m.at && <span>{when(m.at)}</span>}
            <span>{m.project}</span>
          </span>
          {open && (
            full.isPending ? <Skeleton className="mt-2 h-12" />
              : <span className="mt-2 block text-sm whitespace-pre-wrap break-words text-muted-foreground">{full.data?.text ?? m.snippet ?? ''}</span>
          )}
        </span>
      </button>
      <Button size="icon-sm" variant="ghost" className="mt-1" aria-label={`Delete: ${m.text}`} disabled={deleting} onClick={onDelete}><Trash2 /></Button>
    </li>
  )
}
