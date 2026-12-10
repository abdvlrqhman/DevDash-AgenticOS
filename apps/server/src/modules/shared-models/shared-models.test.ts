import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { openDb } from '../../core/db.ts'
import { AppError } from '../../core/http.ts'
import type { User } from '../auth/repo.ts'
import { authMiddleware } from '../auth/routes.ts'
import type { AuthService } from '../auth/service.ts'
import { sharedModelsService } from './service.ts'
import { sharedModelsRoutes } from './routes.ts'

const model = 'codex/custom-reasoner'
const secondModel = 'antigravity/custom-chat'
const geminiModel = 'antigravity/gemini-4-neon'
type ModelReply = { text: string; usage?: { totalTokens: number; estimatedCostUsd: number | null } }

function fixture(t: TestContext) {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const users: User[] = ['admin', 'member', 'admin'].map((role, index) => {
    const user = { id: index + 10, username: `user${index}`, email: `user${index}@test.invalid`, name: `User ${index}`, role } as User
    db.prepare("insert into users(id, username, email, name, role, password_hash, totp_secret) values (?, ?, ?, ?, ?, 'test', 'test')")
      .run(user.id, user.username, user.email, user.name, user.role)
    return user
  })
  const [admin, member, other] = users as [User, User, User]
  const calls: { username: string; input: Record<string, unknown>; reply: ReturnType<typeof Promise.withResolvers<ModelReply>> }[] = []
  const limitCalls: { username: string; reply: ReturnType<typeof Promise.withResolvers<unknown>> }[] = []
  const reviewCalls: { username: string; input: Record<string, unknown>; reply: ReturnType<typeof Promise.withResolvers<unknown>> }[] = []
  const visibleWorktrees = new Set<string>()
  const service = sharedModelsService(db, {
    async request<T>(username: string, message: object) {
      const input = message as Record<string, unknown>
      if (input.op === 'sharedModels.catalog') {
        return { models: [
          { value: model, displayName: 'Custom Reasoner', group: 'Codex', supportedEffortLevels: ['low', 'high'] },
          { value: secondModel, displayName: 'Custom Chat', group: 'Antigravity', supportedEffortLevels: ['low'] },
          { value: geminiModel, displayName: 'Gemini 4 Neon', group: 'Antigravity', supportedEffortLevels: ['low'] },
        ] } as T
      }
      if (input.op === 't3.usage.limits') {
        const reply = Promise.withResolvers<unknown>()
        limitCalls.push({ username, reply })
        return await reply.promise as T
      }
      if (input.op === 'git.reviewChanges') {
        const reply = Promise.withResolvers<unknown>()
        reviewCalls.push({ username, input, reply })
        return await reply.promise as T
      }
      const reply = Promise.withResolvers<ModelReply>()
      calls.push({ username, input, reply })
      return await reply.promise as T
    },
  }, { projectPath: (slug) => `/srv/devdash/projects/${slug}`, canViewSession: (user, id) => user.id === member.id && visibleWorktrees.has(id) })
  const mw = authMiddleware({ sessionUser: (token?: string) => {
    const user = users.find((entry) => entry.username === token)
    return user ? { user } : null
  } } as AuthService)
  const app = sharedModelsRoutes(service, mw)
  app.onError((error, c) => c.text(error.message, error instanceof AppError ? error.status : 500))
  const request = (path: string, user?: User, method = 'GET', body?: object) => app.request(path, {
    method, headers: { 'content-type': 'application/json', cookie: user ? `__Host-devdash=${user.username}` : '' },
    ...(body && { body: JSON.stringify(body) }),
  })
  return { admin, member, other, calls, limitCalls, reviewCalls, visibleWorktrees, service, request, db }
}

test('admins can share an exact model and effort with one member, who owns their conversations', async (t) => {
  const { admin, member, other, request, service, calls } = fixture(t)
  const selection = { recipientId: member.id, model, effort: 'low', name: 'Team Reasoner' }
  assert.equal((await request('/')).status, 401)
  assert.equal((await request('/catalog', member)).status, 403)
  assert.equal((await request('/grants', member, 'POST', selection)).status, 403)
  assert.equal((await request('/grants', admin, 'POST', { ...selection, model: 'codex/unknown' })).status, 400)
  assert.equal((await request('/grants', admin, 'POST', { ...selection, effort: 'max' })).status, 400)
  assert.equal((await request('/grants', admin, 'POST', { ...selection, recipientId: admin.id })).status, 400)
  const created = await request('/grants', admin, 'POST', selection)
  assert.equal(created.status, 200)
  const { share } = await created.json() as { share: ReturnType<typeof service.list>['received'][number] }
  assert.deepEqual(share, { id: share.id, name: selection.name, model, effort: 'low', provider: 'Codex', adminName: admin.name, available: true })
  assert.equal((await request('/grants', admin, 'POST', selection)).status, 409)
  assert.equal((await request(`/grants/${share.id}`, other, 'DELETE')).status, 404)
  assert.deepEqual(service.list(member).received, [share])
  assert.deepEqual(service.list(other).received, [])
  assert.equal((await request('/chats', other, 'POST', { shareId: share.id })).status, 404)
  const { id } = service.createChat(member, share.id)
  assert.equal((await request(`/chats/${id}`, admin)).status, 404)

  const message = { id: randomUUID(), text: 'Are you there?', model: 'codex/unshared', effort: 'high' }
  const url = `/chats/${id}/messages`
  assert.equal((await request(url, other, 'POST', message)).status, 404)
  assert.equal((await request(url, member, 'POST', message)).status, 200)
  assert.equal((await request(url, member, 'POST', message)).status, 200)
  assert.equal((await request(url, member, 'POST', { ...message, id: randomUUID() })).status, 409)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.username, admin.username)
  assert.deepEqual(calls[0]!.input, { op: 'sharedModels.complete', model, effort: 'low', prompt: message.text })
  calls[0]!.reply.resolve({ text: 'Yes, I am.' })
  await new Promise(setImmediate)
  const saved = await (await request(`/chats/${id}`, member)).json() as ReturnType<typeof service.getChat>
  assert.deepEqual(saved.turns, [{ id: message.id, prompt: message.text, reply: 'Yes, I am.', status: 'completed' }])

  service.post(member, id, randomUUID(), 'What did I ask?')
  assert.match(String(calls[1]!.input.prompt), /Are you there\?.*Yes, I am\..*What did I ask\?/)
  assert.equal((await request(`/grants/${share.id}`, admin, 'DELETE')).status, 200)
  calls[1]!.reply.resolve({ text: 'An answer that arrived after revocation' })
  await new Promise(setImmediate)
  assert.deepEqual(service.list(member).received, [])
  assert.equal(service.getChat(member, id).chat.share.available, false)
  assert.equal(service.getChat(member, id).turns.at(-1)?.reply, null)
  assert.equal((await request(url, member, 'POST', { ...message, id: randomUUID() })).status, 404)
})

test('disablement invalidates grants and restart clears interrupted replies', async (t) => {
  const { db, admin, member, service, calls } = fixture(t)
  const share = await service.share(admin, { model, effort: null, recipientId: member.id })
  const { id } = service.createChat(member, share.id)
  service.post(member, id, randomUUID(), 'A reply interrupted by deployment')
  const restarted = sharedModelsService(db, { request: async () => { throw new Error('unexpected provider call') } })
  assert.equal(restarted.getChat(member, id).turns[0]?.status, 'failed')
  db.prepare('update users set disabled_at = unixepoch() where id = ?').run(admin.id)
  assert.equal(restarted.getChat(member, id).chat.share.available, false)
  assert.deepEqual(restarted.list(member).received, [])
  assert.throws(() => restarted.createChat(member, share.id), /unavailable/)
  calls[0]!.reply.resolve({ text: 'A stale reply' })
  await new Promise(setImmediate)
  assert.equal(restarted.getChat(member, id).turns[0]?.reply, null)
})

test('only the chat owner sees that chat’s recorded token and cost totals', async (t) => {
  const { db, admin, member, other, request, service, calls } = fixture(t)
  const share = await service.share(admin, { model, effort: null, recipientId: member.id })
  const first = service.createChat(member, share.id).id
  const second = service.createChat(member, share.id).id
  const send = async (chatId: string, reply: ModelReply) => {
    const id = randomUUID()
    service.post(member, chatId, id, 'A message')
    service.post(member, chatId, id, 'A message')
    calls.at(-1)!.reply.resolve(reply)
    await new Promise(setImmediate)
  }
  await send(first, { text: 'Counted', usage: { totalTokens: 132, estimatedCostUsd: 0.125 } })
  await send(second, { text: 'Separate chat', usage: { totalTokens: 740, estimatedCostUsd: 0.5 } })
  await send(first, { text: 'Counted without a rate', usage: { totalTokens: 49, estimatedCostUsd: null } })
  await send(first, { text: 'Usage missing from an older agent' })
  const response = await request(`/chats/${first}`, member)
  assert.equal(response.status, 200)
  const saved = await response.json() as ReturnType<typeof service.getChat>
  assert.deepEqual(saved.usage, {
    totalTokens: 181, estimatedCostUsd: 0.125, completedReplies: 3, meteredReplies: 2, pricedReplies: 1,
  })
  assert.equal(saved.turns.length, 3)
  assert.equal(calls.length, 4)
  assert.equal((await request(`/chats/${first}`, admin)).status, 404)
  assert.equal((await request(`/chats/${first}`, other)).status, 404)
  assert.equal((await request(`/chats/${first}`)).status, 401)
  const restarted = sharedModelsService(db, { request: async () => { throw new Error('unexpected provider call') } })
  assert.deepEqual({ ...restarted.getChat(member, second).usage }, {
    totalTokens: 740, estimatedCostUsd: 0.5, completedReplies: 1, meteredReplies: 1, pricedReplies: 1,
  })
})

test('shared-chat limit responses contain only the current provider’s permitted window figures', async (t) => {
  const { db, admin, member, other, service, request, limitCalls } = fixture(t)
  db.prepare("insert into projects(id, slug, name, created_by, visibility) values (1, 'app', 'App', ?, 'private')").run(admin.id)
  db.prepare('insert into project_members values (1, ?)').run(member.id)
  const share = await service.share(admin, { model: geminiModel, effort: 'low', recipientId: member.id, project: 'app' })
  const { id } = service.createChat(member, share.id, 'app')
  const path = `/chats/${id}/limits`
  assert.equal((await request(path)).status, 401)
  assert.equal((await request(path, admin)).status, 404)
  assert.equal((await request(path, other)).status, 404)
  assert.equal(limitCalls.length, 0)

  const privateLabel = 'billing-account@gmail.invalid'
  const reset = '2026-12-12T10:00:00Z'
  const window = (kind: string, remainingPercent: number, group?: string) => ({
    id: privateLabel, kind, label: privateLabel, group, groupDetail: privateLabel,
    remainingPercent, usedPercent: 100 - remainingPercent, resetsAt: reset, windowDurationMins: kind === 'session' ? 300 : 10080,
  })
  const account = (id: string, instanceId: string, windows: ReturnType<typeof window>[]) => ({
    id, instanceId, driver: instanceId, email: privateLabel, plan: privateLabel, displayName: privateLabel,
    externalUsage: { url: 'https://provider.test/' + privateLabel }, resetCredits: { availableCount: 2 },
    windows,
  })
  const snapshot = {
    connected: true, notices: [privateLabel], error: privateLabel,
    accounts: [
      account('quota:attached:other-account', 'antigravity', [window('session', 3), window('weekly', 4)]),
      account('provider:codex', 'codex', [window('session', 81), window('weekly', 52)]),
      account('provider:antigravity', 'antigravity', [
        window('session', 97), window('session', 75, 'Claude & GPT models'), window('weekly', 6, 'Claude & GPT models'),
        window('session', 37, 'Gemini models'), window('weekly', 0, 'Gemini models'), window('monthly', 55, 'Gemini models'),
      ]),
    ],
  }
  const pending = request(path, member)
  await new Promise(setImmediate)
  assert.equal(limitCalls[0]?.username, admin.username)
  limitCalls[0]!.reply.resolve(snapshot)
  const response = await pending
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
  assert.deepEqual(await response.json(), { windows: [
    { kind: 'session', remainingPercent: 37, resetsAt: '2026-12-12T10:00:00.000Z', windowDurationMins: 300 },
    { kind: 'weekly', remainingPercent: 0, resetsAt: '2026-12-12T10:00:00.000Z', windowDurationMins: 10080 },
  ] })
  assert.equal(service.getChat(member, id).usage.completedReplies, 0)

  const duringRevocation = request(path, member)
  await new Promise(setImmediate)
  service.revoke(admin, share.id)
  limitCalls[1]!.reply.resolve(snapshot)
  assert.deepEqual(await (await duringRevocation).json(), { windows: [] })
  assert.deepEqual(await (await request(path, member)).json(), { windows: [] })
  assert.equal(limitCalls.length, 2)
})

test('shared chat review reads only the member’s project and accessible worktrees', async (t) => {
  const { db, admin, member, other, service, request, reviewCalls, visibleWorktrees } = fixture(t)
  const project = db.prepare("insert into projects(id, slug, name, created_by, visibility, default_branch) values (?, ?, ?, ?, 'private', 'main')")
  project.run(1, 'app', 'App', admin.id)
  project.run(2, 'docs', 'Docs', admin.id)
  db.prepare('insert into project_members values (1, ?), (2, ?)').run(member.id, member.id)
  const session = db.prepare("insert into claude_sessions (id, owner_id, cwd, worktree, project_id, title) values (?, ?, ?, ?, ?, 'Review')")
  const worktree = '/srv/devdash/worktrees/app/release'
  session.run('release', admin.id, worktree, worktree, 1)
  session.run('docs', admin.id, '/srv/devdash/worktrees/docs/one', '/srv/devdash/worktrees/docs/one', 2)
  const share = await service.share(admin, { model, effort: null, recipientId: member.id, project: 'app' })
  const { id } = service.createChat(member, share.id, 'app')
  const url = `/chats/${id}/changes`
  assert.equal((await request(url)).status, 401)
  assert.equal((await request(url, other)).status, 404)
  visibleWorktrees.add('docs')
  assert.equal((await request(`${url}?sessionId=docs`, member)).status, 404)
  assert.equal((await request(`${url}?sessionId=release`, member)).status, 404)
  assert.equal(reviewCalls.length, 0)

  const pending = request(url, member)
  await new Promise(setImmediate)
  const [checkout] = reviewCalls
  assert.equal(checkout?.username, member.username)
  assert.deepEqual(checkout?.input, { op: 'git.reviewChanges', path: '/srv/devdash/projects/app', base: 'main', file: undefined })
  const changes = { files: [{ path: 'src/app.ts', added: 2, removed: 1 }], diff: null, truncated: false }
  checkout?.reply.resolve(changes)
  const result = await pending
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store')
  assert.deepEqual(await result.json(), changes)

  visibleWorktrees.add('release')
  const diff = { files: [], diff: '+Updated content', truncated: false }
  const diffUrl = `${url}?sessionId=release&file=src%2Fapp.ts`
  const requestDiff = request(diffUrl, member)
  await new Promise(setImmediate)
  assert.deepEqual(reviewCalls[1]?.input, { op: 'git.reviewChanges', path: worktree, base: 'main', file: 'src/app.ts' })
  reviewCalls[1]?.reply.resolve(diff)
  assert.deepEqual(await (await requestDiff).json(), diff)

  const pendingRevocation = request(diffUrl, member)
  await new Promise(setImmediate)
  visibleWorktrees.delete('release')
  reviewCalls[2]?.reply.resolve(diff)
  assert.equal((await pendingRevocation).status, 404)
  db.prepare('delete from project_members where project_id = 1 and user_id = ?').run(member.id)
  assert.equal((await request(url, member)).status, 404)
  assert.equal(reviewCalls.length, 3)
})

test('a teammate can receive several model selections in one project and use each only there', async (t) => {
  const { db, admin, member, other, request, service, calls } = fixture(t)
  const addProject = db.prepare("insert into projects(id, slug, name, created_by, visibility) values (?, ?, ?, ?, ?)")
  addProject.run(1, 'app', 'App', admin.id, 'private')
  addProject.run(2, 'docs', 'Docs', admin.id, 'team')
  const selection = { model, effort: 'low', recipientId: member.id, project: 'app' }
  assert.equal((await request('/projects/app', member)).status, 404)
  assert.equal((await request('/grants', admin, 'POST', selection)).status, 400)
  db.prepare('insert into project_members values (1, ?)').run(member.id)

  const projectShare = await service.share(admin, selection)
  const secondShare = await service.share(admin, { ...selection, model: secondModel })
  const highShare = await service.share(admin, { ...selection, effort: 'high' })
  const personalShare = await service.share(admin, { model, effort: 'low', recipientId: member.id })
  const docsShare = await service.share(admin, { ...selection, project: 'docs' })
  assert.deepEqual(service.list(member).received, [personalShare])
  assert.deepEqual(service.listProject(member, 'app').received, [projectShare, secondShare, highShare])
  assert.deepEqual(service.listProject(member, 'docs').received, [docsShare])
  assert.equal((await request('/projects/app', other)).status, 404)
  assert.equal((await request('/grants', admin, 'POST', selection)).status, 409)
  const projectSettings = await (await request('/projects/app', admin)).json() as ReturnType<typeof service.listProject>
  assert.deepEqual(projectSettings.recipients, [{ id: member.id, username: member.username, name: member.name }])
  for (const [shareId, project] of [[projectShare.id, undefined], [secondShare.id, 'docs'], [personalShare.id, 'app']]) {
    assert.equal((await request('/chats', member, 'POST', { shareId, project })).status, 404)
  }
  const response = await request('/chats', member, 'POST', { shareId: secondShare.id, project: 'app', firstMessage: 'Help with App.' })
  assert.equal(response.status, 200)
  const { id } = await response.json() as { id: string }
  assert.deepEqual(service.getChat(member, id).chat.project, { slug: 'app', name: 'App' })
  assert.deepEqual(service.getChat(member, id).chat.share, secondShare)
  assert.equal(service.getChat(member, id).turns[0]?.prompt, 'Help with App.')
  assert.deepEqual(calls[0]!.input, { op: 'sharedModels.complete', model: secondModel, effort: 'low', prompt: 'Help with App.' })
  assert.throws(() => service.createChat(member, projectShare.id, 'app', 'Another prompt'), /finish replying/)
  assert.deepEqual(service.list(member).chats, [])
  assert.deepEqual(service.listProject(member, 'app').chats.map((chat) => chat.id), [id])
  service.revoke(admin, projectShare.id)
  assert.deepEqual(service.listProject(member, 'app').received, [secondShare, highShare])
  assert.throws(() => service.createChat(member, projectShare.id, 'app'), /unavailable/)
  calls[0]!.reply.resolve({ text: 'Ready to help.' })
  await new Promise(setImmediate)
})

test('project access is checked again for existing chats and purged grants stay project-only', async (t) => {
  const { db, admin, member, service, request, calls } = fixture(t)
  db.prepare("insert into projects(id, slug, name, created_by, visibility) values (1, 'app', 'App', ?, 'private')").run(admin.id)
  db.prepare('insert into project_members values (1, ?)').run(member.id)
  const grant = await service.share(admin, { model, effort: null, recipientId: member.id, project: 'app' })
  const { id } = service.createChat(member, grant.id, 'app')
  service.post(member, id, randomUUID(), 'Use the shared project model.')
  db.prepare('delete from project_members where project_id = 1 and user_id = ?').run(member.id)
  calls[0]!.reply.resolve({ text: 'Late reply' })
  await new Promise(setImmediate)
  assert.equal((await request(`/chats/${id}`, member)).status, 404)
  assert.equal((await request(`/chats/${id}/messages`, member, 'POST', { id: randomUUID(), text: 'Try again' })).status, 404)
  db.prepare('insert into project_members values (1, ?)').run(member.id)
  assert.equal(service.getChat(member, id).turns[0]?.reply, null)
  db.prepare('update projects set archived = 1 where id = 1').run()
  assert.equal(service.getChat(member, id).chat.share.available, false)
  assert.throws(() => service.createChat(member, grant.id, 'app'), /unavailable/)
  db.prepare('delete from projects where id = 1').run()
  assert.deepEqual(service.list(member).received, [])
  assert.throws(() => service.createChat(member, grant.id), /unavailable/)
  assert.equal((await request(`/chats/${id}`, member)).status, 404)
})

test('Hamasa resumes the member’s shared chat and keeps project models in their own context', async (t) => {
  const { db, admin, member, other, request, service, calls } = fixture(t)
  db.prepare("insert into projects(id, slug, name, created_by, visibility) values (1, 'app', 'App', ?, 'private')").run(admin.id)
  db.prepare("insert into projects(id, slug, name, created_by, visibility) values (2, 'docs', 'Docs', ?, 'team')").run(admin.id)
  db.prepare('insert into project_members values (1, ?)').run(member.id)
  const project = await service.share(admin, { model, effort: 'high', recipientId: member.id, project: 'app' })
  const personal = await service.share(admin, { model: secondModel, effort: 'low', recipientId: member.id })
  const choose = (shareId: string | null, project?: string) => request('/hamasa', member, 'PUT', { shareId, project })
  assert.equal((await request('/hamasa')).status, 401)
  assert.equal((await choose(project.id)).status, 404)
  assert.equal((await choose(project.id, 'docs')).status, 404)
  assert.equal((await request('/hamasa?project=app', other)).status, 404)
  const home = await (await choose(personal.id)).json() as ReturnType<typeof service.hamasa>
  const work = await (await choose(project.id, 'app')).json() as ReturnType<typeof service.hamasa>
  assert.ok(home.chatId && work.chatId && home.chatId !== work.chatId)
  assert.equal(service.hamasa(member).chatId, home.chatId)
  assert.equal(service.hamasa(member, 'docs').chatId, home.chatId)
  assert.equal(service.hamasa(member, 'app').chatId, work.chatId)
  assert.deepEqual(home.models.map(m => m.id), [personal.id])
  assert.deepEqual(work.models.map(m => m.id), [personal.id, project.id])
  assert.equal(service.getChat(member, work.chatId).chat.project?.slug, 'app')
  service.post(member, work.chatId, randomUUID(), 'Hello from Hamasa')
  assert.equal(calls[0]?.username, admin.username)
  assert.deepEqual(calls[0]?.input, { op: 'sharedModels.complete', model, effort: 'high', prompt: 'Hello from Hamasa' })
  calls[0]!.reply.resolve({ text: 'Hello!', usage: { totalTokens: 30, estimatedCostUsd: 0.001 } })
  await new Promise(setImmediate)
  assert.equal(service.getChat(member, work.chatId).usage.totalTokens, 30)
  const resumed = await (await choose(project.id, 'app')).json() as ReturnType<typeof service.hamasa>
  assert.equal(resumed.chatId, work.chatId)
  service.revoke(admin, project.id)
  assert.equal(service.hamasa(member, 'app').chatId, home.chatId)
  assert.equal((await choose(project.id, 'app')).status, 404)
  assert.equal(service.selectHamasa(member, null).chatId, null)
})

test('only the sharing admin can edit a grant and later replies use the updated model', async (t) => {
  const { db, admin, member, other, request, service, calls } = fixture(t)
  db.prepare("insert into projects(id, slug, name, created_by) values (1, 'app', 'App', ?)").run(admin.id)
  const settings = { model, effort: 'low', recipientId: member.id, project: 'app' }
  const grant = await service.share(admin, settings)
  const alternative = await service.share(admin, { ...settings, effort: 'high' })
  const { id } = service.createChat(member, grant.id, 'app', 'First message')
  const url = `/grants/${grant.id}`
  assert.equal((await request(url, member, 'PATCH', { name: 'Member edit' })).status, 403)
  assert.equal((await request(url, other, 'PATCH', { name: 'Other admin edit' })).status, 404)
  assert.equal((await request(url, admin, 'PATCH', { project: 'docs' })).status, 400)
  assert.equal((await request(url, admin, 'PATCH', { recipientId: other.id })).status, 400)
  assert.equal((await request(url, admin, 'PATCH', { effort: 'high' })).status, 409)
  assert.equal((await request(url, admin, 'PATCH', { model: secondModel, effort: 'high' })).status, 400)

  const changed = await request(url, admin, 'PATCH', { model: secondModel, effort: 'low', name: 'App Assistant' })
  assert.equal(changed.status, 200)
  const expected = { ...grant, model: secondModel, effort: 'low', provider: 'Antigravity', name: 'App Assistant' }
  assert.deepEqual(await changed.json(), { share: expected })
  assert.deepEqual(service.listProject(member, 'app').received, [expected, alternative])
  assert.deepEqual(service.list(member).received, [])
  assert.equal(calls[0]!.input.model, model)
  calls[0]!.reply.resolve({ text: 'First reply' })
  await new Promise(setImmediate)
  assert.equal(service.getChat(member, id).turns[0]?.reply, 'First reply')
  assert.deepEqual(service.getChat(member, id).chat.share, expected)

  service.post(member, id, randomUUID(), 'Follow-up')
  assert.equal(calls[1]!.input.model, secondModel)
  assert.equal(calls[1]!.input.effort, 'low')
  calls[1]!.reply.resolve({ text: 'Second reply' })
  await new Promise(setImmediate)
})

test('a concurrent revocation wins over a model edit waiting for validation', async (t) => {
  const { admin, member, service } = fixture(t)
  const grant = await service.share(admin, { model, effort: null, recipientId: member.id })
  const pending = assert.rejects(service.edit(admin, grant.id, { model: secondModel }), /unavailable/)
  service.revoke(admin, grant.id)
  await pending
  assert.deepEqual(service.list(member).received, [])
})
