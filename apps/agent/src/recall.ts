// The memory before Compacks: one SQLite file in the member's home (~/.local/share/devdash/memory.db, mode 0600) that
// DevDash wrote until Compacks took over (pins, compaction summaries, each turn's reply and steps, commits, session
// cards, claude-mem imports). Nothing reads or writes it any more but the one-time migration (compacks.ts migrate and
// archive), which opens it read-only: its pins became Compacks pins, everything else Compacks' archive. The file stays
// exactly as it was: the rollback's backup.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type Row = {
  id: number; kind: string; type: string; title: string; body: string; session_id: string | null; session_title: string | null
  project: string | null; cwd: string | null; agent: string | null; files: string; teammate: number; created_at: number
  valid_until: number | null; superseded_by: number | null; key: string
}

export const dbPath = () => process.env.DEVDASH_MEMORY_DB || join(homedir(), '.local', 'share', 'devdash', 'memory.db')

/** Its rows, pins or everything else, oldest first; read-only (SQLite never writes the file). Empty: no memory.db. */
export function rows(pins: boolean): Row[] {
  if (!existsSync(dbPath())) return []
  const d = new DatabaseSync(dbPath(), { readOnly: true })
  try { return d.prepare(`select * from memories where kind ${pins ? '=' : '<>'} 'pin' order by created_at, id`).all() as Row[] } finally { d.close() }
}
