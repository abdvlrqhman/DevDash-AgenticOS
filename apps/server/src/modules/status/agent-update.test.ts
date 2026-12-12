import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../core/db.ts'
import { AppError } from '../../core/http.ts'
import type { AgentsService } from '../agents/service.ts'
import { RELEASE, statusService } from './service.ts'

function setup() {
  const db = openDb(':memory:')
  const add = db.prepare("insert into users (id, email, username, name, password_hash, totp_secret, role) values (?, ?, ?, ?, 'x', 'x', ?)")
  add.run(1, 'a@x.io', 'ann', 'Ann', 'member')
  add.run(2, 'b@x.io', 'bob', 'Bob', 'member')
  add.run(3, 'c@x.io', 'cat', 'Cat', 'member')
  add.run(4, 'd@x.io', 'dee', 'Dee', 'admin')
  const sent: { username: string; op: string }[] = []
  // Ann's agent runs this server's code; Bob's an older release, which missed the deploy's request to restart; Cat's is
  // from before agents could say (it knows neither question).
  const states: Record<string, object> = {
    ann: { release: RELEASE, upgrading: false, answering: 0, waiting: 0, background: 0, uploads: 0 },
    bob: { release: 'abc123def456', upgrading: false, answering: 2, waiting: 1, background: 0, uploads: 1 },
  }
  const agents = {
    request: async (username: string, msg: { op: string }) => {
      sent.push({ username, op: msg.op })
      if (username === 'cat' && msg.op !== 'upgrade') throw new AppError(400, 'agent_error', 'unknown op')
      return msg.op === 'agent.state' ? states[username] : { ok: true }
    },
  } as unknown as AgentsService
  const status = statusService({ db, agents, services: {} as never, browser: {} as never, runDir: '', dataDir: '', version: '1.0.0' })
  const user = (id: number, username: string, role = 'member') => ({ id, username, role })
  return { status, sent, ann: user(1, 'ann'), bob: user(2, 'bob'), dee: user(4, 'dee', 'admin') }
}

test("an agent behind the server's release says what it waits for, and is asked again to update by itself", async () => {
  const { status, sent } = setup()
  assert.deepEqual(await status.agentUpdate('ann'), { behind: false, holds: { answering: 0, waiting: 0, background: 0, uploads: 0 } })
  assert.deepEqual(await status.agentUpdate('bob'), { behind: true, holds: { answering: 2, waiting: 1, background: 0, uploads: 1 } })
  assert.deepEqual(await status.agentUpdate('cat'), { behind: true, holds: null }, 'from before it could say: older by definition')
  assert.deepEqual(sent.filter((s) => s.op === 'upgrade').map((s) => s.username), ['bob', 'cat'], 'not Ann, who runs the new code')
})

test('"Restart now" restarts only your own agent, or anyone\'s for an admin, and only a real member\'s', async () => {
  const { status, sent, ann, bob, dee } = setup()
  await status.restartAgent(ann, 'ann')
  await assert.rejects(status.restartAgent(bob, 'ann'), (e: AppError) => e.status === 403)
  await assert.rejects(status.restartAgent(bob, '../ann'), (e: AppError) => e.status === 403, 'refused before the name is looked at')
  await status.restartAgent(dee, 'bob')
  await assert.rejects(status.restartAgent(dee, '../../run/devdash/helper'), (e: AppError) => e.status === 404)
  await assert.rejects(status.restartAgent(dee, 'cat'), /from before it could be restarted from here/)
  assert.deepEqual(sent.filter((s) => s.op === 'agent.restart').map((s) => s.username), ['ann', 'bob', 'cat'])
})
