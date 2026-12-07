import { join } from 'node:path'
import type { Db } from '../../core/db.ts'
import { now } from '../../core/db.ts'
import { requestLine } from '../../core/unix.ts'
import { z } from 'zod'
import type { User } from '../auth/repo.ts'

/**
 * Keeps each member's Linux account in step with DevDash via the root helper (deploy/helper).
 * Never blocks sign-in: failures are stored on the user row and retried on the next server start.
 */
export function provisioningService({ db, runDir, onReady }: { db: Db; runDir: string; onReady?: (username: string) => void }) {
  const s = {
    set: db.prepare('update users set provisioned_at = ?, provision_error = ? where id = ?'),
    pending: db.prepare('select id, email, username, name, role from users where disabled_at is null'),
  }

  async function ensure(u: User) {
    if (!runDir) return void s.set.run(now(), null, u.id) // dev machine: no host integration
    try {
      const r = await requestLine<{ ok: boolean; error?: string }>(join(runDir, 'helper.sock'), {
        cmd: 'user-ensure',
        args: {
          username: u.username,
          name: u.name.replace(/[:,\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80) || u.username,
          ...(z.email().safeParse(u.email).success ? { email: u.email } : {}), // git identity is skipped without one
          admin: u.role === 'admin',
        },
      }, 120_000)
      if (!r.ok) throw new Error(r.error)
      s.set.run(now(), null, u.id)
      onReady?.(u.username)
    } catch (err) {
      const msg = (err as Error).message.slice(0, 300)
      s.set.run(null, msg, u.id)
      console.error(`provisioning ${u.username} failed: ${msg}`)
    }
  }

  return {
    ensure,
    /** Linux password for an admin (sudo in the admin shell). The password only passes through to chpasswd. */
    async setServerPassword(username: string, password: string) {
      if (!runDir) throw new Error('This needs DevDash running on its Linux server.')
      const r = await requestLine<{ ok: boolean; error?: string }>(join(runDir, 'helper.sock'), { cmd: 'set-password', args: { username, password } }, 30_000)
      if (!r.ok) throw new Error(r.error?.replace(/^refused: /, '') ?? 'Could not set the password.')
    },
    /** Lets every member run git in a shared checkout (see the helper's git-safe-dir). */
    async gitSafeDir(path: string) {
      if (!runDir) return
      const r = await requestLine<{ ok: boolean; error?: string }>(join(runDir, 'helper.sock'), { cmd: 'git-safe-dir', args: { path } }, 30_000)
      if (!r.ok) throw new Error(r.error ?? 'Could not register the project folder.')
    },
    /**
     * Moves a deleted project's folders into the trash, back, or removes them for good (the helper's project-trash,
     * project-restore and project-purge; see projects/trash.ts). Without the helper (local development) nothing moves.
     */
    async projectFolders(cmd: 'project-trash' | 'project-restore' | 'project-purge', id: number, slug: string) {
      if (!runDir) return
      const r = await requestLine<{ ok: boolean; error?: string }>(join(runDir, 'helper.sock'), { cmd, args: { id, slug } }, 10 * 60_000)
      if (!r.ok) throw new Error(r.error?.replace(/^refused: /, '') ?? 'Could not move the project folder.')
    },
    /** Ensures this member's own isolated devdash-t3@<user> service is enabled and listening on a private loopback port. */
    async ensureT3(username: string, port?: number): Promise<{ enabled: boolean; port?: number; url?: string } | null> {
      if (!runDir) return null
      const r = await requestLine<{ ok: boolean; error?: string; enabled?: boolean; port?: number; url?: string }>(
        join(runDir, 'helper.sock'),
        { cmd: 't3-ensure', args: { username, ...(port ? { port } : {}) } },
        30_000,
      )
      if (!r.ok) throw new Error(r.error?.replace(/^refused: /, '') ?? 'Could not start your T3 Code service.')
      return { enabled: r.enabled !== false, port: r.port, url: r.url }
    },
    /** Applies a project's visibility to its folders (helper project-access): users null for the whole team. */
    async lockProject(a: { id: number; slug: string; owner: string; users: string[] | null }) {
      if (!runDir) return
      const r = await requestLine<{ ok: boolean; error?: string }>(join(runDir, 'helper.sock'), { cmd: 'project-access', args: a }, 60_000)
      if (!r.ok) throw new Error(r.error?.replace(/^refused: /, '') ?? 'Could not change who can open the project folder.')
    },
    usernames: () => (s.pending.all() as User[]).map((u) => u.username),
    /** Idempotent: re-applies every active member (role changes, missed sign-ups, a fresh host). */
    async reconcileAll() {
      for (const u of s.pending.all() as User[]) await ensure(u)
    },
  }
}

export type ProvisioningService = ReturnType<typeof provisioningService>
