import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { openDb } from '../../core/db.ts'
import { createHub } from '../../core/hub.ts'
import type { AgentsService } from '../agents/service.ts'
import { servicesService } from './service.ts'

const PORT = 20985 // a real listener, so `ports` has something to name

function setup(sees: (userId: number) => boolean = () => true) {
  const db = openDb(':memory:')
  const add = db.prepare("insert into users (id, email, username, name, password_hash, totp_secret, role) values (?, ?, ?, ?, 'x', 'x', ?)")
  add.run(1, 'a@x.io', 'ann', 'Ann Lee', 'member')
  add.run(2, 'b@x.io', 'bob', 'Bob Day', 'member')
  add.run(3, 'c@x.io', 'cat', 'Cat Ng', 'admin')
  db.prepare("insert into services (name, owner_id, cwd, command, port, public) values ('shop', 1, '/srv/devdash/projects/shop', 'npm start', ?, 1)").run(PORT)
  const ops: string[] = []
  const rpcs = new Map<string, (username: string, params: unknown) => unknown>()
  const agents = {
    request: async (_u: string, m: { op: string; path?: string }) => {
      ops.push(m.op)
      return m.op === 'fs.dir' ? { path: m.path } : m.op === 'service.status' ? { services: {} } : { text: 'output' }
    },
    onRpc: (method: string, fn: (username: string, params: unknown) => unknown) => void rpcs.set(method, fn),
  } as unknown as AgentsService
  // A team project: everyone may open what runs in it (projects' seesFolder).
  const svc = servicesService({ db, agents, hub: createHub(), notify: (async () => {}) as never, previewUrl: (n) => `https://x:8443/service/${n}/`, basePath: (n) => `/service/${n}/`, sees: (id) => sees(id), projectOf: () => 'Shop' })
  const u = (id: number) => db.prepare('select * from users where id = ?').get(id) as { id: number; username: string; role: 'member' | 'admin'; name: string } as never
  return { svc, ops, rpcs, ann: u(1), bob: u(2), cat: u(3) }
}

test("a service follows its project's sharing until its owner makes it theirs alone", async () => {
  const server = createServer()
  await new Promise<void>((r) => server.listen(PORT, '127.0.0.1', () => r()))
  try {
    const { svc, ops, ann, bob, cat } = setup()
    const named = (who: never) => svc.ports(who).find((p) => p.port === PORT)?.service
    assert.equal(svc.get(bob, 'shop').private, false, 'by default it follows its project')
    assert.deepEqual(svc.list(bob).map((s) => s.name), ['shop'])
    assert.equal(named(bob), 'shop')

    assert.throws(() => svc.setPrivate(bob, 'shop', true), /belongs to Ann Lee/, 'only its owner or an admin changes it')
    ops.length = 0
    const s = svc.setPrivate(ann, 'shop', true)
    assert.equal(s.private, true)
    assert.equal(s.public, false, 'going private turns its public link off')
    assert.ok(!ops.includes('service.stop') && !ops.includes('service.start'), 'no restart')

    // For anyone else it doesn't exist: not listed, not by name, not its port's name, not its output.
    assert.deepEqual(svc.list(bob), [])
    assert.throws(() => svc.get(bob, 'shop'), /There is no service called shop/)
    assert.equal(named(bob), '(not shared with you)')
    await assert.rejects(svc.logs(bob, 'shop', 10), /There is no service called shop/)
    assert.throws(() => svc.logsAccess(bob, 'shop'), /There is no service called shop/)
    assert.throws(() => svc.setPrivate(bob, 'shop', false), /There is no service called shop/, "nor who it belongs to")
    await assert.rejects(svc.stop(bob, 'shop'), /There is no service called shop/)
    assert.deepEqual(svc.list(cat), [], 'admins included, as with a private project')

    // Its owner keeps all of it.
    assert.deepEqual(svc.list(ann).map((x) => x.name), ['shop'])
    assert.equal(named(ann), 'shop')
    assert.equal(await svc.logs(ann, 'shop', 10), 'output')

    // A public link on a private service is refused; a form that leaves it off still saves.
    await assert.rejects(svc.edit(ann, 'shop', { public: true }), /can't have a public link/)
    await svc.edit(ann, 'shop', { public: false, command: 'npm run dev' })

    // An admin can open it up again (as they can change any service); the link stays off.
    const back = svc.setPrivate(cat, 'shop', false)
    assert.equal(back.private, false)
    assert.equal(back.public, false)
    assert.deepEqual(svc.list(bob).map((x) => x.name), ['shop'])
    assert.equal(named(bob), 'shop')
  } finally {
    server.close()
  }
})

test('`devdash service add --private` and `devdash service private <name> on|off`', async () => {
  const { rpcs } = setup()
  const add = (await rpcs.get('services.add')!('ann', { name: 'api', cwd: '/home/ann/api', command: 'node .', private: true })) as { private: boolean }
  assert.equal(add.private, true)
  assert.equal((rpcs.get('services.private')!('ann', { name: 'api', on: false }) as { private: boolean }).private, false)
  assert.throws(() => rpcs.get('services.private')!('bob', { name: 'api', on: true }), /belongs to Ann Lee/)
  const plain = (await rpcs.get('services.add')!('ann', { name: 'web', cwd: '/home/ann/web', command: 'node .' })) as { private: boolean }
  assert.equal(plain.private, false, 'not private unless asked')
})

test("in a private project not shared with them, a teammate can't read a service's logs either; its owner and admins can", async () => {
  const { svc, ann, bob, cat } = setup((id) => id === 1)
  await assert.rejects(svc.logs(bob, 'shop', 10), /There is no service called shop/)
  assert.throws(() => svc.logsAccess(bob, 'shop'), /There is no service called shop/)
  assert.equal(await svc.logs(ann, 'shop', 10), 'output')
  assert.equal(await svc.logs(cat, 'shop', 10), 'output')
})
