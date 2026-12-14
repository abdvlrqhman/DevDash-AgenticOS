import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../../app.ts'
import { openDb } from '../../core/db.ts'
import { base32Decode, hotp, totpStep } from '../../core/crypto.ts'

const ORIGIN = 'https://space.test'

function setup() {
  const db = openDb(':memory:')
  const config = { origin: ORIGIN, spaceName: 'Test', dataDir: mkdtempSync(join(tmpdir(), 'dd-')), port: 0, masterKey: randomBytes(32), trustCfIp: false, runDir: '', projectsRoot: '/tmp/devdash-test', servicesPort: 8443, version: '0.0.0', repo: 'example/devdash', githubToken: null }
  const { app, auth } = createApp({ db, config })
  /** A browser of its own: its own session cookie. */
  const client = () => {
    let cookie = ''
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await app.request(path, {
        method,
        headers: { origin: ORIGIN, 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      const set = res.headers.get('set-cookie')
      if (set) cookie = set.split(';')[0]!
      return { status: res.status, body: (await res.json()) as any, setCookie: set }
    }
    return { call, clearCookie: () => (cookie = '') }
  }
  /** Someone who accepted an invite, signed in in their own browser. */
  const enrol = async (email: string, username: string, role: 'admin' | 'member') => {
    const { token } = auth.createInvite({ email, username, role }, null, null)
    const b = client()
    const secret = base32Decode((await b.call('GET', `/api/auth/invites/${token}`)).body.totpSecret)
    const acc = await b.call('POST', `/api/auth/invites/${token}`, { name: username, password: 'old password', code: hotp(secret, totpStep()) })
    assert.equal(acc.status, 200)
    return { ...b, id: acc.body.user.id as number, secret, backupCodes: acc.body.backupCodes as string[] }
  }
  return { auth, db, client, enrol, ...client() }
}

test('invite → accept → me → logout → login with backup code', async () => {
  const { auth, call, clearCookie } = setup()
  const { token } = auth.createInvite({ email: 'Ada@Example.com', username: 'ada', role: 'admin' }, null, null)

  const inv = await call('GET', `/api/auth/invites/${token}`)
  assert.equal(inv.status, 200)
  assert.equal(inv.body.username, 'ada')
  const secret = base32Decode(inv.body.totpSecret)

  const bad = await call('POST', `/api/auth/invites/${token}`, { name: 'Ada', password: 'short', code: '000000' })
  assert.equal(bad.status, 400, 'wrong code')

  const acc = await call('POST', `/api/auth/invites/${token}`, { name: 'Ada', password: 'a long enough password', code: hotp(secret, totpStep()) })
  assert.equal(acc.status, 200, JSON.stringify(acc.body))
  assert.match(acc.setCookie!, /^__Host-devdash=.+; Path=\/; HttpOnly; Secure; SameSite=Lax$/, 'session cookie, no Max-Age')
  assert.equal(acc.body.backupCodes.length, 10)

  assert.equal((await call('POST', `/api/auth/invites/${token}`, { name: 'Ada', password: 'a long enough password', code: hotp(secret, totpStep()) })).status, 410, 'invite is single use')
  assert.equal((await call('GET', '/api/auth/me')).body.user.email, 'Ada@Example.com')

  await call('POST', '/api/auth/logout')
  clearCookie()
  assert.equal((await call('GET', '/api/auth/me')).status, 401)

  // Same TOTP code as enrollment: replay must fail.
  const replay = await call('POST', '/api/auth/login', { login: 'ada@example.com', password: 'a long enough password', code: hotp(secret, totpStep()), remember: true })
  assert.equal(replay.status, 401)

  const backup = acc.body.backupCodes[0].toLowerCase()
  const ok = await call('POST', '/api/auth/login', { login: 'ada@example.com', password: 'a long enough password', code: backup, remember: true })
  assert.equal(ok.status, 200)
  assert.match(ok.setCookie!, /Max-Age=2592000/, 'remember me = 30 days')
  clearCookie()
  const reused = await call('POST', '/api/auth/login', { login: 'ada@example.com', password: 'a long enough password', code: backup, remember: true })
  assert.equal(reused.status, 401, 'backup codes are single use')
  const byUsername = await call('POST', '/api/auth/login', { login: 'ADA', password: 'a long enough password', code: acc.body.backupCodes[1], remember: false })
  assert.equal(byUsername.status, 200, 'username works as the sign-in identifier')
})

test('wrong password, unknown email and cross-origin requests are rejected', async () => {
  const { auth, call } = setup()
  auth.createInvite({ email: 'b@example.com', username: 'bob', role: 'member' }, null, null)
  assert.equal((await call('POST', '/api/auth/login', { login: 'b@example.com', password: 'nope', code: '123456', remember: false })).status, 401)
  assert.equal((await call('POST', '/api/auth/login', { login: 'ghost@example.com', password: 'nope', code: '123456', remember: false })).status, 401)
  assert.equal((await call('POST', '/api/auth/login', { login: 'b@example.com', password: 'x', code: '123456', remember: false }, { origin: 'https://evil.test' })).status, 403)
})

test('invite validation: usernames and duplicates', () => {
  const { auth } = setup()
  for (const username of ['root', 'Bad', '1abc', 'a', 'systemd-x', 'has space']) {
    assert.throws(() => auth.createInvite({ email: `${randomBytes(4).toString('hex')}@x.com`, username, role: 'member' }, null, null), /Username/)
  }
  auth.createInvite({ email: 'c@example.com', username: 'carol', role: 'member' }, null, null)
  assert.throws(() => auth.createInvite({ email: 'd@example.com', username: 'carol', role: 'member' }, null, null), /taken/)
})

test('members: list for everyone, invites for admins only', async () => {
  const { auth, call } = setup()
  const { token } = auth.createInvite({ email: 'm@example.com', username: 'mem', role: 'member' }, null, null)
  const secret = base32Decode((await call('GET', `/api/auth/invites/${token}`)).body.totpSecret)
  await call('POST', `/api/auth/invites/${token}`, { name: 'Mem', password: 'a long enough password', code: hotp(secret, totpStep()) })
  assert.equal((await call('GET', '/api/members')).status, 200)
  assert.equal((await call('POST', '/api/members/invites', { email: 'n@example.com', username: 'newbie', role: 'member' })).status, 403)
})

test('well-known endpoint is public and CORS-open', async () => {
  const { call } = setup()
  const r = await call('GET', '/.well-known/devdash.json', undefined, { origin: 'https://anything.test' })
  assert.deepEqual(r.body, { app: 'devdash', name: 'Test', version: '0.0.0', api: 1 })
})

test('change password: needs the current one, signs out other devices, short passwords allowed', async () => {
  const { auth, call } = setup()
  const { token } = auth.createInvite({ email: 'p@example.com', username: 'pat', role: 'member' }, null, null)
  const secret = base32Decode((await call('GET', `/api/auth/invites/${token}`)).body.totpSecret)
  const acc = await call('POST', `/api/auth/invites/${token}`, { name: 'Pat', password: 'old', code: hotp(secret, totpStep()) })
  assert.equal(acc.status, 200, 'no minimum length')
  // a second device
  const other = await auth.login({ login: 'p@example.com', password: 'old', code: acc.body.backupCodes[0], remember: false }, { ip: 'x', ua: 'x' })
  assert.ok(auth.sessionUser(other.token))

  assert.equal((await call('POST', '/api/auth/password', { current: 'nope', next: 'new' })).status, 400)
  const ok = await call('POST', '/api/auth/password', { current: 'old', next: 'new' })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.signedOutSessions, 1)
  assert.equal(auth.sessionUser(other.token), null, 'other device signed out')
  assert.equal((await call('GET', '/api/auth/me')).status, 200, 'this device stays signed in')
  await assert.rejects(auth.login({ login: 'p@example.com', password: 'old', code: acc.body.backupCodes[1], remember: false }, { ip: 'x', ua: 'x' }))
  assert.ok(await auth.login({ login: 'p@example.com', password: 'new', code: acc.body.backupCodes[2], remember: false }, { ip: 'x', ua: 'x' }))

  assert.equal((await call('POST', '/api/auth/email', { password: 'wrong', email: 'pat@new.com' })).status, 400)
  const changed = await call('POST', '/api/auth/email', { password: 'new', email: 'pat@new.com' })
  assert.equal(changed.body.user.email, 'pat@new.com')
})

test('sign-in reset: admins only, one link at a time, needs the member\'s authenticator, single use, signs out everywhere', async () => {
  const { auth, db, client, enrol } = setup()
  const admin = await enrol('ad@example.com', 'adm', 'admin')
  const mem = await enrol('me@example.com', 'mem', 'member')
  const meta = { ip: 'x', ua: 'x' }
  const other = await auth.login({ login: 'mem', password: 'old password', code: mem.backupCodes[0]!, remember: true }, meta)

  assert.equal((await mem.call('POST', `/api/members/${admin.id}/reset`, { resetTotp: false })).status, 403, 'members can\'t')
  assert.equal((await admin.call('POST', `/api/members/${admin.id}/reset`, { resetTotp: false })).status, 400, 'not for yourself')
  assert.equal((await admin.call('POST', `/api/members/${mem.id}/reset`, { resetTotp: 'yes' })).status, 400, 'validated')
  const first = await admin.call('POST', `/api/members/${mem.id}/reset`, { resetTotp: false })
  const link = await admin.call('POST', `/api/members/${mem.id}/reset`, { resetTotp: false })
  assert.match(link.body.link, /^https:\/\/space\.test\/reset\/.+/)
  const token = link.body.link.split('/').pop()
  assert.equal((await client().call('GET', `/api/auth/resets/${first.body.link.split('/').pop()}`)).status, 404, 'a new link replaces the earlier one')
  assert.ok(db.prepare("select 1 from audit where actor_id = ? and action = 'member.reset_link' and target = 'mem'").get(admin.id), 'in the audit log')
  assert.match((db.prepare('select title from notifications where user_id = ?').get(mem.id) as { title: string }).title, /adm made a sign-in reset link for you/, 'the member is told')
  assert.equal((db.prepare('select count(*) n from password_resets').get() as { n: number }).n, 1)
  assert.notEqual((db.prepare('select token_hash from password_resets').get() as { token_hash: string }).token_hash, token, 'stored hashed')

  const anon = client()
  const info = await anon.call('GET', `/api/auth/resets/${token}`)
  assert.deepEqual([info.body.username, info.body.resetTotp, info.body.totpSecret], ['mem', false, null], 'their current authenticator is never shown')
  assert.equal((await anon.call('POST', `/api/auth/resets/${token}`, { password: 'new password' })).status, 400, 'a code is required')
  assert.equal((await anon.call('POST', `/api/auth/resets/${token}`, { password: 'new password', code: '000000' })).status, 400, 'the link alone is not enough')
  const ok = await anon.call('POST', `/api/auth/resets/${token}`, { password: 'new password', code: hotp(mem.secret, totpStep() + 1) })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.backupCodes, null)
  assert.equal((await anon.call('GET', '/api/auth/me')).body.user.username, 'mem', 'signed in')
  assert.equal(auth.sessionUser(other.token), null, 'their other devices are signed out')
  assert.equal((await mem.call('GET', '/api/auth/me')).status, 401)
  assert.equal((await client().call('POST', `/api/auth/resets/${token}`, { password: 'again', code: hotp(mem.secret, totpStep() + 1) })).status, 410, 'single use')

  await assert.rejects(auth.login({ login: 'mem', password: 'old password', code: mem.backupCodes[1]!, remember: false }, meta))
  assert.ok(await auth.login({ login: 'mem', password: 'new password', code: mem.backupCodes[2]!, remember: false }, meta), 'kept backup codes')
})

test('sign-in reset with a new authenticator; links expire; wrong codes use a link up', async () => {
  const { auth, db, client, enrol } = setup()
  const admin = await enrol('ad@example.com', 'adm', 'admin')
  const mem = await enrol('me@example.com', 'mem', 'member')
  const meta = { ip: 'x', ua: 'x' }
  const tokenOf = async (id: number, resetTotp: boolean) => (await admin.call('POST', `/api/members/${id}/reset`, { resetTotp })).body.link.split('/').pop() as string

  const token = await tokenOf(mem.id, true)
  const b = client()
  const info = await b.call('GET', `/api/auth/resets/${token}`)
  assert.equal(info.body.resetTotp, true)
  const secret = base32Decode(info.body.totpSecret)
  assert.equal((await b.call('POST', `/api/auth/resets/${token}`, { password: 'new password', code: hotp(mem.secret, totpStep() + 1) })).status, 400, 'the old authenticator no longer counts')
  const ok = await b.call('POST', `/api/auth/resets/${token}`, { password: 'new password', code: hotp(secret, totpStep()) })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.backupCodes.length, 10)
  await assert.rejects(auth.login({ login: 'mem', password: 'new password', code: mem.backupCodes[0]!, remember: false }, meta), 'old backup codes are gone')
  assert.ok(await auth.login({ login: 'mem', password: 'new password', code: ok.body.backupCodes[0], remember: false }, meta))

  const expired = await tokenOf(mem.id, false)
  db.prepare('update password_resets set expires_at = unixepoch() - 1').run()
  assert.equal((await client().call('GET', `/api/auth/resets/${expired}`)).status, 410)

  // A leaked link with the authenticator kept: only a few guesses at the code, then it's used up.
  const third = await enrol('th@example.com', 'third', 'member')
  const guessed = await tokenOf(third.id, false)
  const thief = client()
  for (let i = 0; i < 5; i++) assert.equal((await thief.call('POST', `/api/auth/resets/${guessed}`, { password: 'mine now', code: '000000' })).status, 400)
  assert.equal((await thief.call('POST', `/api/auth/resets/${guessed}`, { password: 'mine now', code: hotp(third.secret, totpStep() + 1) })).status, 410)
})
