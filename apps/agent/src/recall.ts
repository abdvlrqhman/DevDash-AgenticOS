// The memory before Compacks, read-only: one SQLite file in the member's home (~/.local/share/devdash/memory.db, mode
// 0600) that DevDash wrote until Compacks took over (pins, compaction summaries, each turn's reply and steps, commits,
// session cards, claude-mem imports), scrubbed on the way in. Nothing is added any more; it stays searchable (FTS5,
// bm25) for what Compacks' search doesn't read (commits, session cards, imports, sessions of removed worktrees and
// DevDash transcripts too old to name their folder), and the member can still delete from it (Account → Memory), as retention does. Its pins went to
// Compacks once (compacks.ts migrate); switching back to the memory before Compacks finds it as it was. Private to the member, and
// never read in a teammate's turn (compacks.ts tool).
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type Row = {
  id: number; kind: string; type: string; title: string; body: string; session_id: string | null; session_title: string | null
  project: string | null; cwd: string | null; agent: string | null; files: string; teammate: number; created_at: number
  valid_until: number | null; superseded_by: number | null; key: string
}

const SCHEMA = `
create table if not exists memories (
  id integer primary key,
  kind text not null, type text not null, title text not null, body text not null,
  session_id text, session_title text, project text, cwd text, agent text,
  files text not null default '', teammate integer not null default 0,
  created_at integer not null, valid_until integer, superseded_by integer,
  key text not null unique, hash text not null
);
create index if not exists memories_project on memories(project, created_at);
create index if not exists memories_session on memories(session_id, created_at);
create index if not exists memories_hash on memories(hash);
create virtual table if not exists memories_fts using fts5(title, body, files, session_title, project,
  content='memories', content_rowid='id', tokenize='porter unicode61 remove_diacritics 2');
create table if not exists meta (k text primary key, v text not null);`

const FTS = 'title, body, files, session_title, project'
const FTS_VERSION = '2' // 2: Arabic normalized (arabic())
const normed = (row: string) => FTS.split(', ').map((c) => `ar_norm(${row}.${c})`).join(', ')
const TRIGGERS = `
create temp trigger memories_ai after insert on main.memories begin
  insert into memories_fts(rowid, ${FTS}) values (new.id, ${normed('new')});
end;
create temp trigger memories_ad after delete on main.memories begin
  insert into memories_fts(memories_fts, rowid, ${FTS}) values ('delete', old.id, ${normed('old')});
end;
create temp trigger memories_au after update of ${FTS} on main.memories begin
  insert into memories_fts(memories_fts, rowid, ${FTS}) values ('delete', old.id, ${normed('old')});
  insert into memories_fts(rowid, ${FTS}) values (new.id, ${normed('new')});
end;`

const TASHKEEL = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E8\u06EA-\u06ED\u0640]/g
const PREFIXES = ['وال', 'بال', 'كال', 'فال', 'لل', 'ال', 'و', 'ف', 'ب', 'ل', 'ك']
/**
 * Arabic as indexed and searched (porter's stemming is for English): no tashkeel or tatweel, one alef, ى as ي, ة as ه,
 * and a word's article or one-letter prefix off when four letters or more are left (الميموري, والميموري: ميموري). Word
 * for word, so snippet() still finds the stored words. Other text as it is. Pure, tested.
 * shortcut: tashkeel splits a stored word into several for the tokenizer, so a snippet of vowelled text can be off by a
 * few words; strip it at store time too if vowelled text turns up.
 */
export function arabic(t: string): string {
  if (!/[\u0600-\u06FF]/.test(t)) return t
  return t.replace(TASHKEEL, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[\u0621-\u064A]+/g, (w) => { const p = PREFIXES.find((x) => w.startsWith(x) && w.length - x.length >= 4); return p ? w.slice(p.length) : w })
}

export const dbPath = () => process.env.DEVDASH_MEMORY_DB || join(homedir(), '.local', 'share', 'devdash', 'memory.db')
let db: DatabaseSync | null = null
let openPath = ''
function open(): DatabaseSync {
  const path = dbPath()
  if (db && openPath === path) return db
  db?.close()
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // Created 0600 before SQLite opens it: its -wal and -shm files take the database file's mode.
  closeSync(openSync(path, 'a', 0o600))
  db = new DatabaseSync(path)
  db.exec('pragma journal_mode = wal; pragma busy_timeout = 2000;')
  db.function('ar_norm', { deterministic: true }, (t) => (typeof t === 'string' ? arabic(t) : t))
  db.exec(SCHEMA)
  // The index takes the text through ar_norm, by triggers of this connection's own (temp ones: an older agent opening the
  // file still writes, with triggers of its own, which this one then drops and indexes everything again).
  const older = db.prepare("select 1 from sqlite_master where type = 'trigger' and name in ('memories_ai', 'memories_ad', 'memories_au')").get()
  db.exec(`drop trigger if exists main.memories_ai; drop trigger if exists main.memories_ad; drop trigger if exists main.memories_au; ${TRIGGERS}`)
  const v = (db.prepare("select v from meta where k = 'fts'").get() as { v: string } | undefined)?.v
  if (older || v !== FTS_VERSION) {
    db.exec(`begin; insert into memories_fts(memories_fts) values ('delete-all');
      insert into memories_fts(rowid, ${FTS}) select id, ${normed('memories')} from memories;
      insert into meta (k, v) values ('fts', '${FTS_VERSION}') on conflict(k) do update set v = excluded.v; commit;`)
  }
  openPath = path
  return db
}
/** Closes the database (tests switch DEVDASH_MEMORY_DB between them). */
export const close = () => { db?.close(); db = null; openPath = '' }

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t)
const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim()
/** About what a text costs in tokens: four characters to one in English, about two in Arabic (and other scripts). */
export const tokens = (t: string) => Math.ceil((t.length + t.replace(/[\x00-\x7f]/g, '').length) / 4)
export const byId = (id: number) => (open().prepare('select * from memories where id = ?').get(id) as Row | undefined) ?? null
/** Every pin, the owner's and teammates', replaced ones too, oldest first (compacks.ts migrate). */
export const pins = () => open().prepare("select * from memories where kind = 'pin' order by created_at, id").all() as Row[]

// ---------------------------------------------------------------------------------------------------------------------
// Search

const STOP = new Set(('a an and are as at be but by did do does for from had has have how i in is it its of on or our so that the their them then there '
  + 'these this to was we were what when where which who why will with you your us me my can could should would about into than after before').split(' '))
/** Words of a model's or person's query, each quoted for MATCH ("1M", hyphens and quotes break the raw syntax). */
export function terms(q: string): string[] {
  const words = (arabic(q.toLowerCase()).match(/[\p{L}\p{N}_][\p{L}\p{N}_.]*/gu) ?? []).map((w) => w.replace(/\.+$/, ''))
  const kept = words.filter((w) => w && !STOP.has(w))
  return [...new Set(kept.length ? kept : words)].slice(0, 12).map((w) => `"${w.replace(/"/g, '')}"`)
}

export type Filters = {
  project?: string | null; kind?: string | null; since?: number | null; until?: number | null; file?: string | null
  sessionId?: string | null; superseded?: boolean; limit?: number
  /** Pins made in a teammate's turn too (not the owner's word: left out unless asked for). */
  teammate?: boolean
}
const where = (f: Filters, args: (string | number)[]) => {
  const w: string[] = []
  if (!f.superseded) w.push('m.superseded_by is null')
  if (!f.teammate) w.push("not (m.kind = 'pin' and m.teammate = 1)")
  if (f.project) { w.push('m.project = ?'); args.push(f.project) }
  if (f.kind) { w.push('(m.kind = ? or m.type = ?)'); args.push(f.kind, f.kind) }
  if (f.since) { w.push('m.created_at >= ?'); args.push(f.since) }
  if (f.until) { w.push('m.created_at < ?'); args.push(f.until) }
  if (f.file) { w.push("m.files like ? escape '\\'"); args.push(`%${f.file.replace(/[\\%_]/g, (c) => `\\${c}`)}%`) }
  if (f.sessionId) { w.push('m.session_id = ?'); args.push(f.sessionId) }
  return w
}
/** Pins and commits say most per word: they rank above a turn's reply that only mentions the words. */
const WEIGHT = `(case m.kind when 'pin' then 1.6 when 'commit' then 1.4 when 'summary' then 1.2 when 'import' then 1.1 else 1.0 end)`
export type Hit = Row & { snippet: string; score: number }

/**
 * Best matches first (bm25 over title, body, files, session title, project; all words first, then any of them), or the
 * newest with no query. Current entries only unless `superseded`.
 */
export function search(query: string, f: Filters = {}): Hit[] {
  const d = open()
  const limit = Math.min(Math.max(f.limit ?? 8, 1), 50)
  const t = terms(query)
  if (!t.length) {
    const args: (string | number)[] = []
    const w = where(f, args)
    return (d.prepare(`select m.*, substr(m.body, 1, 160) as snippet, 0 as score from memories m ${w.length ? `where ${w.join(' and ')}` : ''}
      order by m.created_at desc limit ${limit}`).all(...args) as Hit[])
  }
  const run = (match: string, skip: number[], n = limit) => {
    const args: (string | number)[] = [match]
    const w = where(f, args)
    if (skip.length) w.push(`m.id not in (${skip.join(',')})`)
    return d.prepare(`select m.*, snippet(memories_fts, 1, '', '', '…', 16) as snippet,
        bm25(memories_fts, 6.0, 1.0, 2.0, 2.0, 0.5) * ${WEIGHT} as score
      from memories_fts join memories m on m.id = memories_fts.rowid
      where memories_fts match ? ${w.length ? `and ${w.join(' and ')}` : ''} order by score limit ${n}`).all(...args) as Hit[]
  }
  const all = run(t.join(' '), [])
  if (all.length >= limit || t.length === 1) return all
  // Any of the words: the entries that have more of them first (a rare word alone outranks the rest in bm25), then bm25.
  const words = t.map((w) => w.slice(1, -1))
  const any = run(t.join(' OR '), all.map((h) => h.id), 100)
  const cover = (h: Hit) => {
    const text = arabic(`${h.title}\n${h.body}\n${h.files}`.toLowerCase())
    let n = 0
    // A word's stem, roughly as porter cuts it; a word of one or two letters ("C", "1M") whole.
    for (const w of words) if (new RegExp(`(^|[^\\p{L}\\p{N}])${esc(w.length > 4 ? w.slice(0, w.length - 2) : w)}${w.length <= 2 ? '(?![\\p{L}\\p{N}])' : ''}`, 'u').test(text)) n++
    for (let i = 1; i < words.length; i++) if (new RegExp(`${esc(words[i - 1]!)}\\W+${esc(words[i]!)}(?![\\p{L}\\p{N}])`, 'u').test(text)) n += 0.5 // in that order: a phrase
    return n
  }
  const ranked = any.map((h) => ({ h, c: cover(h) })).sort((a, b) => b.c - a.c || a.h.score - b.h.score).map((x) => x.h)
  return [...all, ...ranked].slice(0, limit)
}
const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
/** A result as one compact index line: enough to choose, with what reading it in full would cost. */
export const indexLine = (h: Row & { snippet?: string }) =>
  `#${h.id} ${day(h.created_at)} ${h.type}${h.kind === h.type ? '' : `/${h.kind}`}${h.teammate ? ' (teammate\'s turn)' : ''}`
  + `${h.session_title ? ` · "${clip(h.session_title, 36)}"` : ''}${h.project ? ` · ${h.project}` : ''}`
  + ` · ${clip(oneLine(h.title), 80)}${h.snippet && !h.title.includes(oneLine(h.snippet).slice(0, 30)) ? ` — ${clip(oneLine(h.snippet), 100)}` : ''}`
  + ` (~${tokens(h.title + h.body)} tok)`

/** Entries around one: the same session's, in order (or the same project's, when it has no session). */
export function timeline(id: number, before = 3, after = 3): Row[] {
  const d = open()
  const a = byId(id)
  if (!a) throw new Error(`No memory #${id}.`)
  const b = Math.min(Math.max(before, 0), 20), n = Math.min(Math.max(after, 0), 20)
  const [col, val] = a.session_id ? ['session_id', a.session_id] : ['project', a.project ?? '']
  const older = d.prepare(`select * from memories where ${col} = ? and (created_at < ? or (created_at = ? and id < ?)) order by created_at desc, id desc limit ${b}`).all(val, a.created_at, a.created_at, a.id) as Row[]
  const newer = d.prepare(`select * from memories where ${col} = ? and (created_at > ? or (created_at = ? and id > ?)) order by created_at, id limit ${n}`).all(val, a.created_at, a.created_at, a.id) as Row[]
  return [...older.reverse(), a, ...newer]
}

/** Entries in full (at most 20, about 12k characters in all; one alone up to the 8,000 a body keeps). */
export function get(ids: number[]): string {
  const out: string[] = []
  let used = 0
  for (const id of [...new Set(ids)].slice(0, 20)) {
    const r = byId(id)
    if (!r) { out.push(`#${id}: no such memory.`); continue }
    const text = `#${r.id} ${new Date(r.created_at).toISOString().slice(0, 16).replace('T', ' ')} ${r.type}/${r.kind}${r.teammate ? " (written in a teammate's turn, not the owner's word)" : ''}`
      + `${r.superseded_by ? ` (superseded by #${r.superseded_by})` : ''}\nSession: ${r.session_title ?? '?'}${r.session_id ? ` (${r.session_id})` : ''}`
      + `${r.project ? ` · project ${r.project}` : ''}${r.agent ? ` · ${r.agent}` : ''}\n${r.title}\n${clip(r.body, 8000)}${r.files ? `\nFiles: ${r.files.split('\n').join(', ')}` : ''}`
    if (used + text.length > 12_000 && out.length) { out.push(`(stopped before #${id}: ask for the rest separately)`); break }
    out.push(text)
    used += text.length
  }
  return out.join('\n\n')
}

// ---------------------------------------------------------------------------------------------------------------------
// The web's list, deleting, retention

/** For Account → Memory: newest first, or best matches. */
export function list(q: string, f: Filters & { offset?: number }) {
  const hits = search(q, { ...f, superseded: true, teammate: true, limit: Math.min(f.limit ?? 50, 100) })
  return hits.map((h) => ({ id: h.id, kind: h.kind, type: h.type, title: h.title, snippet: clip(oneLine(h.snippet || h.body), 220), sessionId: h.session_id,
    sessionTitle: h.session_title, project: h.project, agent: h.agent, at: h.created_at, superseded: h.superseded_by !== null, teammate: !!h.teammate }))
}
export const remove = (id: number) => open().prepare('delete from memories where id = ?').run(id).changes > 0
export const clear = () => Number(open().prepare('delete from memories').run().changes)
export function stats() {
  const d = open()
  const kinds = d.prepare('select kind, count(*) as n from memories group by kind').all() as { kind: string; n: number }[]
  return { total: kinds.reduce((a, k) => a + k.n, 0), kinds: Object.fromEntries(kinds.map((k) => [k.kind, k.n])) }
}
export const meta = (k: string) => (open().prepare('select v from meta where k = ?').get(k) as { v: string } | undefined)?.v ?? null
export const setMeta = (k: string, v: string) => void open().prepare('insert into meta (k, v) values (?, ?) on conflict(k) do update set v = excluded.v').run(k, v)

/**
 * What retention removes: session cards, turns, compaction summaries and pins made in a teammate's turn older than `days`.
 * The owner's pins, commits and imports stay.
 */
export const PRUNED = ['digest', 'turn', 'summary']
export function prune(days: number, now = Date.now()) {
  const d = open()
  const cut = now - days * 86_400_000
  const n = Number(d.prepare(`delete from memories where (kind in (${PRUNED.map(() => '?').join(',')}) or (kind = 'pin' and teammate = 1)) and created_at < ?`).run(...PRUNED, cut).changes)
  // A replaced entry outlives its retention only as long as what replaced it is kept.
  const s = Number(d.prepare('delete from memories where superseded_by is not null and valid_until < ? and kind <> ?').run(cut, 'pin').changes)
  setMeta('pruned_at', String(now))
  return n + s
}
/** At most once a day, with the member's latest retention. */
export function pruneDaily(days: number) {
  if (Date.now() - Number(meta('pruned_at') ?? 0) > 86_400_000) prune(days)
}
