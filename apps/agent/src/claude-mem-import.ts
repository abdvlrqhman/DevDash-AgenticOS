// One-off, opt-in import of the member's claude-mem data into DevDash memory (recall.ts): its observations, session
// summaries and prompts. claude-mem's database is opened read-only and never changed. Every entry is keyed by its
// claude-mem id (a second import adds only what's new), skipped when the same content is already stored, and scrubbed
// on the way in like everything else (recall.put).
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ownerWords } from './ledger.ts'
import * as recall from './recall.ts'

export const claudeMemDb = () => join(homedir(), '.claude-mem', 'claude-mem.db')
const list = (v: unknown): string[] => {
  try { const a = JSON.parse(String(v ?? '[]')); return Array.isArray(a) ? a.map(String).filter(Boolean) : [] } catch { return [] }
}
const TYPES = new Set(['decision', 'bugfix', 'feature', 'discovery', 'change', 'refactor'])
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>

/** Imports what isn't imported yet. Returns the counts; throws a plain sentence when there's nothing to read. */
export function importClaudeMem(path = claudeMemDb()) {
  if (!existsSync(path)) throw new Error('No claude-mem data found for you (~/.claude-mem/claude-mem.db).')
  const src = new DatabaseSync(path, { readOnly: true })
  const counts = { observations: 0, summaries: 0, prompts: 0, skipped: 0 }
  const add = (e: recall.Entry, n: keyof typeof counts) => {
    if (recall.meta(`imported:${e.key}`) || recall.has(e.type, e.title, e.body)) { counts.skipped++; return }
    recall.put(e)
    recall.setMeta(`imported:${e.key}`, '1')
    counts[n]++
  }
  const tables = new Set((src.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((t) => t.name))
  try {
    // Its sessions, to put a session id and opening prompt on what came from them.
    const sessions = new Map<string, { id: string; title: string | null }>()
    if (tables.has('sdk_sessions')) for (const s of src.prepare('select * from sdk_sessions').all() as R[]) {
      sessions.set(String(s.memory_session_id ?? ''), { id: String(s.content_session_id ?? ''), title: s.custom_title ? String(s.custom_title) : s.user_prompt ? String(s.user_prompt).slice(0, 80) : null })
    }
    const sess = (r: R) => sessions.get(String(r.memory_session_id ?? ''))
    if (tables.has('observations')) for (const o of src.prepare('select * from observations order by id').all() as R[]) {
      const facts = list(o.facts)
      const body = [o.subtitle, o.narrative, facts.length ? `Facts: ${facts.join('; ')}` : '', o.text].filter((x) => typeof x === 'string' && x.trim()).join('\n')
      const s = sess(o)
      add({
        kind: 'import', type: TYPES.has(String(o.type)) ? String(o.type) : 'discovery', title: String(o.title ?? o.subtitle ?? 'claude-mem observation'), body: body || String(o.title ?? ''),
        files: [...list(o.files_modified), ...list(o.files_read)], project: o.project ? String(o.project) : null, sessionId: s?.id ?? null, sessionTitle: s?.title ?? null,
        agent: 'claude-mem', at: Number(o.created_at_epoch) || undefined, key: `cm:obs:${o.id}`,
      }, 'observations')
    }
    if (tables.has('session_summaries')) for (const m of src.prepare('select * from session_summaries order by id').all() as R[]) {
      const part = (k: string, label: string) => (typeof m[k] === 'string' && m[k].trim() ? `${label}: ${m[k].trim()}` : '')
      const body = [part('request', 'Request'), part('investigated', 'Investigated'), part('learned', 'Learned'), part('completed', 'Completed'), part('next_steps', 'Next steps'), part('notes', 'Notes')].filter(Boolean).join('\n')
      if (!body) continue
      const s = sess(m)
      add({
        kind: 'import', type: 'summary', title: `Session summary: ${String(m.request ?? s?.title ?? 'session').slice(0, 120)}`, body, files: [...list(m.files_edited), ...list(m.files_read)],
        project: m.project ? String(m.project) : null, sessionId: s?.id ?? null, sessionTitle: s?.title ?? null, agent: 'claude-mem', at: Number(m.created_at_epoch) || undefined, key: `cm:sum:${m.id}`,
      }, 'summaries')
    }
    if (tables.has('user_prompts')) for (const p of src.prepare('select * from user_prompts order by id').all() as R[]) {
      // Only the owner's own words: not a teammate's message in a shared session, nor DevDash's own (ledger.ts ownerWords).
      const text = ownerWords(String(p.prompt_text ?? ''))?.trim()
      if (!text) { counts.skipped++; continue }
      add({
        kind: 'import', type: 'prompt', title: text, body: text, sessionId: p.content_session_id ? String(p.content_session_id) : null,
        agent: 'claude-mem', at: Number(p.created_at_epoch) || undefined, key: `cm:prompt:${p.id}`,
      }, 'prompts')
    }
  } finally {
    src.close()
  }
  return counts
}
