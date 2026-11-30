// Per-member accounting for the pinned CLIProxyAPI v8 usage queue. Only normalized counts are persisted.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { isPool, poolGet, poolUsagePath, setupScript } from './account-pool.ts'
import { profileDir, profileNames } from './opencode.ts'
import { assertRegularMemberUid } from './t3-local.ts'
import { buildUsageWindowQuery, type T3UsagePeriod } from './t3-usage.ts'

type Json = Record<string, unknown>
export function obj(value: unknown): Json { return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {} }
export type LinkedAccount = { id: string; driver: 'codex' | 'antigravity' | 'claude'; label: string; file: string }
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const dayMs = 86_400_000
const run = promisify(execFile)
const managedPools = () => profileNames().filter(isPool)
function privateDir(path: string) {
  const st = lstatSync(path)
  return st.isDirectory() && st.uid === assertRegularMemberUid(process.getuid?.()) && !(st.mode & 0o077)
}
export function privateFile(path: string, maxBytes: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== assertRegularMemberUid(process.getuid?.()) || (st.mode & 0o077) || st.size > maxBytes) throw new Error('Invalid pool file.')
    return readFileSync(fd, 'utf8')
  } finally { closeSync(fd) }
}
export function linkedAccounts(dir: string): LinkedAccount[] {
  const folder = join(dir, 'accounts')
  if (!privateDir(dir) || !privateDir(folder)) return []
  const accounts: LinkedAccount[] = []
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const file = join(folder, entry.name)
    try {
      const cred = obj(JSON.parse(privateFile(file, 512 * 1024)))
      const driver = cred.type
      if (driver !== 'codex' && driver !== 'antigravity' && driver !== 'claude') continue
      // CLIProxyAPI Auth.indexSeed for file-backed OAuth accounts uses "<type>:<absolute path>".
      const id = hash(driver + ':' + file).slice(0, 16)
      const email = typeof cred.email === 'string' && /^[^\s@]+@[^\s@]+$/.test(cred.email) && cred.email.length <= 254 ? cred.email : null
      accounts.push({ id, driver, label: email ?? 'Account ' + id.slice(0, 8), file })
    } catch { /* Ignore non-credential files and entries replaced during sign-in. */ }
  }
  const seen = new Set<string>()
  const duplicate = new Set<string>()
  for (const a of accounts) {
    const key = a.driver + ':' + a.label
    if (seen.has(key)) duplicate.add(key)
    seen.add(key)
  }
  for (const a of accounts) if (duplicate.has(a.driver + ':' + a.label)) a.label += ' · ' + a.id.slice(0, 8)
  return accounts.sort((a, b) => a.driver.localeCompare(b.driver) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
}
export function poolRoster() {
  return managedPools().flatMap(profile => linkedAccounts(profileDir(profile)))
}

function usageDb(dir: string) {
  if (!privateDir(dir)) throw new Error('Invalid pool directory.')
  const path = join(dir, 'usage.sqlite')
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077)) throw new Error('Invalid usage database.')
  } finally { closeSync(fd) }
  const db = new DatabaseSync(path, { timeout: 2000 })
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, account TEXT NOT NULL, at INTEGER NOT NULL, total INTEGER NOT NULL, input INTEGER NOT NULL,
    output INTEGER NOT NULL, cached INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS events_by_time ON events(at);
  CREATE TABLE IF NOT EXISTS meter (id INTEGER PRIMARY KEY CHECK(id=1), started INTEGER NOT NULL, checked INTEGER NOT NULL);`)
  return db
}
type Counts = { input: number; output: number; cached: number; total: number }
type UsageEvent = Counts & { id: string; account: string; at: number }
function validCount(n: unknown): n is number { return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 }
export function parsePoolEvents(records: unknown[]): UsageEvent[] {
  const events: UsageEvent[] = []
  for (const raw of records) {
    const row = obj(raw)
    if (row.generate === false || typeof row.auth_index !== 'string' || !/^[a-f0-9]{16}$/.test(row.auth_index) ||
        typeof row.execution_id !== 'string' || !row.execution_id || typeof row.timestamp !== 'string') continue
    const at = Date.parse(row.timestamp)
    const b = obj(row.token_breakdown), i = obj(b.input), o = obj(b.output)
    const { total_tokens: total, unclassified_tokens: other } = b
    const { total_tokens: input, cache_read_tokens: cached } = i
    const output = o.total_tokens
    if (!Number.isFinite(at) || b.schema_version !== 2 || !validCount(total) || !validCount(input) || !validCount(output) ||
        !validCount(other) || !validCount(cached) || input + output + other !== total || cached > input || total === 0) continue
    events.push({ id: hash([row.auth_index, row.execution_id, row.timestamp].join('\0')), account: row.auth_index, at, total, input, output, cached })
  }
  return events
}
export function storePoolEvents(db: DatabaseSync, events: UsageEvent[], now: number) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const insert = db.prepare('INSERT OR IGNORE INTO events (id,account,at,total,input,output,cached) VALUES (?,?,?,?,?,?,?)')
    for (const e of events) insert.run(e.id, e.account, e.at, e.total, e.input, e.output, e.cached)
    db.prepare('DELETE FROM events WHERE at < ?').run(now - 92 * dayMs)
    db.prepare('INSERT INTO meter VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET checked=excluded.checked').run(now, now)
    db.exec('COMMIT')
  } catch (err) { db.exec('ROLLBACK'); throw err }
}

const pending = new Map<string, UsageEvent[]>()
export async function drainPoolUsage(dir: string) {
  if (!privateDir(dir)) throw new Error('Invalid pool directory.')
  const port = Number(privateFile(join(dir, 'port'), 16))
  const ca = privateFile(join(dir, 'tls.pem'), 32768)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid pool port.')
  const db = usageDb(dir)
  try {
    const retry = pending.get(dir)
    if (retry) { storePoolEvents(db, retry, Date.now()); pending.delete(dir) }
    if ((await poolGet(port, ca, poolUsagePath)).status !== 401) throw new Error('Account pool management authentication required.')
    const key = privateFile(join(dir, 'usage-key'), 64)
    for (let batch = 0; batch < 16; batch++) {
      const { status, body } = await poolGet(port, ca, poolUsagePath, key)
      if (status !== 200) throw new Error('Account pool usage unavailable.')
      const records: unknown = JSON.parse(body)
      if (!Array.isArray(records)) throw new Error('Invalid account pool queue.')
      const events = parsePoolEvents(records)
      pending.set(dir, events)
      storePoolEvents(db, events, Date.now())
      pending.delete(dir)
      if (records.length < 32) break
    }
  } finally { db.close() }
}
export function startPoolCollector() {
  let running = false
  const nextSetup = new Map<string, number>()
  const poll = async () => {
    if (running) return
    running = true
    try {
      for (const profile of managedPools()) {
        const dir = profileDir(profile)
        if (!linkedAccounts(dir).length) continue
        try { await drainPoolUsage(dir) } catch {
          if (Date.now() >= (nextSetup.get(dir) ?? 0)) {
            nextSetup.set(dir, Date.now() + 5 * 60_000)
            await run(setupScript, ['start', profile], { timeout: 12_000 }).catch(() => {})
          }
        }
      }
    } finally { running = false }
  }
  const tick = () => void poll().catch(() => {})
  tick()
  setInterval(tick, 10_000).unref()
}

// Find the first instant in the local calendar day, including DST transitions.
function dayStart(day: string, tz: string) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
  const utc = Date.parse(day + 'T00:00:00Z')
  let lo = utc - dayMs, hi = utc + dayMs
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (fmt.format(mid) < day) lo = mid + 1
    else hi = mid
  }
  return lo
}
export function poolTokenUsage(period: T3UsagePeriod, tz: string, now = new Date()) {
  const q = buildUsageWindowQuery(period, tz, now)
  const end = now.getTime() + 1
  const start = period === 'day' ? end - dayMs : dayStart(q.sinceDay, q.timeZone)
  return managedPools().flatMap(profile => {
    const dir = profileDir(profile)
    const roster = linkedAccounts(dir)
    if (!roster.length) return []
    const totals = new Map<string, Counts>()
    let started: number | null = null, checked: number | null = null
    if (existsSync(join(dir, 'usage.sqlite'))) {
      const db = usageDb(dir)
      try {
        const meter = db.prepare('SELECT started,checked FROM meter WHERE id=1').get()
        if (meter) { started = Number(meter.started); checked = Number(meter.checked) }
        const rows = db.prepare('SELECT account,SUM(total) AS total,SUM(input) AS input,SUM(output) AS output,SUM(cached) AS cached FROM events WHERE at>=? AND at<? GROUP BY account').all(start, end)
        for (const row of rows) totals.set(String(row.account), { total: Number(row.total), input: Number(row.input), output: Number(row.output), cached: Number(row.cached) })
      } finally { db.close() }
    }
    return roster.map(({ id, driver, label }) => ({ id, driver, label, started, checked,
      tokens: started === null ? null : totals.get(id) ?? { total: 0, input: 0, output: 0, cached: 0 } }))
  })
}
