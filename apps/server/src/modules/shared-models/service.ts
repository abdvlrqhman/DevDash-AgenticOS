import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { ops as gitOps } from '../../../../agent/src/git.ts'
import type { T3LimitsResponse } from '../../../../agent/src/t3-usage.ts'
import { transaction, type Db } from '../../core/db.ts'
import { AppError, rateLimit } from '../../core/http.ts'
import type { AgentsService } from '../agents/service.ts'
import type { User } from '../auth/repo.ts'
import { promptTitle } from '../claude/service.ts'
import { worksInSql } from '../projects/access.ts'
import { sharedLimitWindows, type SharedLimitWindow } from './limits.ts'

type CatalogModel = { value: string; displayName: string; group: string; supportedEffortLevels: string[] }
type ShareRow = {
  id: string; admin_id: number; admin_username: string; admin_name: string; recipient_id: number; recipient_name: string
  model: string; name: string; provider: string; effort: string | null; available: 0 | 1
  project_id: number | null; project_only: 0 | 1; project_slug: string | null; project_name: string | null
}
type ProjectRow = { id: number; slug: string; name: string; archived: 0 | 1; default_branch: string | null }
type ChatRow = { chat_id: string; title: string | null; updated_at: number }
type Turn = { id: string; prompt: string; reply: string | null; status: 'working' | 'completed' | 'failed' }
type SessionUsage = {
  totalTokens: number | null
  estimatedCostUsd: number | null
  completedReplies: number
  meteredReplies: number
  pricedReplies: number
}
type ModelSettings = { model: string; name?: string; effort: string | null }
type Selection = ModelSettings & { recipientId: number; project?: string }
type ReviewWorkspaces = {
  projectPath: (slug: string) => string
  canViewSession: (user: User, id: string) => boolean
}
type ReviewChanges = Awaited<ReturnType<typeof gitOps.reviewChanges>>

const shareDto = (s: ShareRow) => ({
  id: s.id, name: s.name, model: s.model, provider: s.provider, effort: s.effort, available: Boolean(s.available),
  adminName: s.admin_name,
})
const projectDto = (s: ShareRow) => s.project_slug ? { slug: s.project_slug, name: s.project_name! } : null
const modelOption = (s: ShareRow) => ({ ...shareDto(s), project: projectDto(s) })
const chatDto = (s: ShareRow & ChatRow) => ({
  id: s.chat_id, title: s.title ?? 'New chat', updatedAt: s.updated_at, share: shareDto(s),
  project: projectDto(s),
})

const shareMissing = () => new AppError(404, 'share_not_found', 'This shared model is unavailable.')
const duplicateShare = (project: boolean) => new AppError(409, 'already_shared', project
  ? 'This model and thinking level are already shared with this member in this project.'
  : 'This model and thinking level are already shared with this member.')

function transcript(prompt: string, turns: Pick<Turn, 'prompt' | 'reply'>[]) {
  const history: { role: string; content: string }[] = []
  let room = 48_000 - prompt.length
  for (const turn of turns) {
    if (!turn.reply || turn.prompt.length + turn.reply.length > room) break
    room -= turn.prompt.length + turn.reply.length
    history.unshift({ role: 'user', content: turn.prompt }, { role: 'assistant', content: turn.reply })
  }
  if (!history.length) return prompt
  return 'Continue the conversation below. Answer the last user message.\n\n' +
    JSON.stringify([...history, { role: 'user', content: prompt }])
}

export function sharedModelsService(db: Db, agents: Pick<AgentsService, 'request'>, review?: ReviewWorkspaces) {
  const available = `s.revoked_at is null and a.disabled_at is null and a.role = 'admin' and r.disabled_at is null
    and (s.project_only = 0 or (p.id is not null and p.deleted_at is null and p.archived = 0
      and ${worksInSql('p', 'a.id')} and ${worksInSql('p', 'r.id')}))`
  const fields = `s.*, a.username as admin_username, a.name as admin_name, r.name as recipient_name,
    p.slug as project_slug, p.name as project_name, (${available}) as available`
  const joins = 'join users a on a.id = s.admin_id join users r on r.id = s.recipient_id left join projects p on p.id = s.project_id'
  const shares = `select ${fields} from shared_models s ${joins}`
  const chats = `select ${fields}, c.id as chat_id, c.title, c.updated_at from shared_model_chats c join shared_models s on s.id = c.share_id ${joins}`
  const scope = '((?2 is null and s.project_only = 0) or s.project_id = ?2)'
  const q = {
    // Keep the first project share selected by default as more models are added.
    received: db.prepare(`${shares} where s.recipient_id = ?1 and ${scope} and ${available}
      order by case when ?2 is null then -s.created_at else s.rowid end, s.name`),
    sent: db.prepare(`${shares} where s.admin_id = ?1 and ${scope} and s.revoked_at is null and r.disabled_at is null order by s.created_at desc, r.name`),
    owned: db.prepare(`${chats} where s.recipient_id = ?1 and ${scope} order by c.updated_at desc, c.rowid desc`),
    chat: db.prepare(`${chats} where c.id = ? and s.recipient_id = ?`),
    share: db.prepare(`${shares} where s.id = ? and s.recipient_id = ? and ${available}`),
    selection: db.prepare(`${shares} where s.id = ? and s.recipient_id = ?`),
    options: db.prepare(`${shares} where s.recipient_id = ? and ${available} order by p.name, s.name, s.rowid`),
    editable: db.prepare(`${shares} where s.id = ? and s.admin_id = ? and ${available}`),
    recipient: db.prepare('select 1 from users where id = ? and disabled_at is null'),
    project: db.prepare(`select p.id, p.slug, p.name, p.archived, p.default_branch from projects p where p.slug = ?1 and p.deleted_at is null and ${worksInSql('p', '?2')}`),
    worktree: db.prepare('select worktree from claude_sessions where id = ? and project_id = ? and archived = 0 and listed = 1'),
    projectRecipients: db.prepare(`select u.id, u.username, u.name from users u join projects p on p.id = ? and p.deleted_at is null and p.archived = 0
      where u.disabled_at is null and u.id <> ? and ${worksInSql('p', 'u.id')} order by u.name`),
    admin: db.prepare("select 1 from users where id = ? and role = 'admin' and disabled_at is null"),
    insert: db.prepare(`insert into shared_models(id, admin_id, recipient_id, model, name, provider, effort, project_id, project_only)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict do nothing`),
    edit: db.prepare('update or ignore shared_models set model = ?, name = ?, provider = ?, effort = ? where id = ? and admin_id = ? and revoked_at is null'),
    revoke: db.prepare('update shared_models set revoked_at = unixepoch() where id = ? and admin_id = ? and revoked_at is null'),
    createChat: db.prepare('insert into shared_model_chats(id, share_id) values (?, ?)'),
    hamasaChat: db.prepare('select chat_id from hamasa_shared_chats where share_id = ?'),
    selectHamasa: db.prepare(`insert into hamasa_shared_chats(share_id, chat_id, selected) values (?, ?, 1)
      on conflict (share_id) do update set selected = 1`),
    clearHamasa: db.prepare(`update hamasa_shared_chats set selected = 0 where selected = 1 and share_id in (
      select id from shared_models where recipient_id = ? and project_id is ?)`),
    activeHamasa: db.prepare(`select h.chat_id from hamasa_shared_chats h join shared_models s on s.id = h.share_id ${joins}
      where h.selected = 1 and s.recipient_id = ? and (s.project_only = 0 or s.project_id is ?) and ${available}
      order by s.project_only desc limit 1`),
    discardChat: db.prepare('delete from shared_model_chats where id = ?'),
    touch: db.prepare('update shared_model_chats set title = coalesce(title, ?), updated_at = unixepoch() where id = ?'),
    turns: db.prepare('select id, prompt, reply, status from shared_model_turns where chat_id = ? order by rowid'),
    usage: db.prepare(`select sum(total_tokens) as totalTokens, sum(estimated_cost_usd) as estimatedCostUsd,
      count(*) as completedReplies, count(total_tokens) as meteredReplies, count(estimated_cost_usd) as pricedReplies
      from shared_model_turns where chat_id = ? and status = 'completed'`),
    context: db.prepare(`select prompt, reply from shared_model_turns where chat_id = ? and status = 'completed' order by rowid desc limit 16`),
    existingTurn: db.prepare('select prompt, chat_id from shared_model_turns where id = ?'),
    working: db.prepare(`select 1 from shared_model_turns t join shared_model_chats c on c.id = t.chat_id
      join shared_models s on s.id = c.share_id where s.recipient_id = ? and t.status = 'working' limit 1`),
    addTurn: db.prepare("insert into shared_model_turns(id, chat_id, prompt, status) values (?, ?, ?, 'working')"),
    finishTurn: db.prepare(`update shared_model_turns set status = ?, reply = ?, total_tokens = ?, estimated_cost_usd = ?
      where id = ? and status = 'working'`),
  }
  db.exec("update shared_model_turns set status = 'failed' where status = 'working'")

  const requireAdmin = (user: User) => {
    if (user.role !== 'admin' || !q.admin.get(user.id)) throw new AppError(403, 'forbidden', 'Admins only.')
  }
  const requireProject = (user: User, slug: string) => {
    const project = q.project.get(slug, user.id) as ProjectRow | undefined
    if (!project) throw new AppError(404, 'not_found', 'There is no such project.')
    return project
  }
  const requireRecipient = (recipient: number, admin: User, project: ProjectRow | null) => {
    if (recipient === admin.id || !q.recipient.get(recipient)) throw new AppError(400, 'bad_recipient', 'Choose an active team member.')
    if (project?.archived) throw new AppError(409, 'project_archived', 'Restore the project before sharing a model.')
    if (project && !q.project.get(project.slug, recipient)) throw new AppError(400, 'bad_recipient', 'Choose a member who has access to this project.')
  }
  const catalog = async (user: User, model?: string) => {
    requireAdmin(user)
    const { models } = await agents.request<{ models: CatalogModel[] }>(user.username, { op: 'sharedModels.catalog', ...(model && { model }) }, 90_000)
    return models.map(({ value, displayName, group, supportedEffortLevels }) => ({
      value, displayName, group, supportedEffortLevels,
    }))
  }
  const validateModel = async (admin: User, model: string, effort: string | null) => {
    const offered = (await catalog(admin, model)).find((entry) => entry.value === model)
    if (!offered) throw new AppError(400, 'bad_model', 'Choose a shareable model from your connected T3 Code providers.')
    if (effort && !offered.supportedEffortLevels.includes(effort)) {
      throw new AppError(400, 'bad_effort', 'Choose a thinking level offered by this model.')
    }
    return offered
  }
  const editable = (admin: User, id: string) => {
    requireAdmin(admin)
    const share = q.editable.get(id, admin.id) as ShareRow | undefined
    if (!share) throw shareMissing()
    return share
  }
  const findChat = (user: User, id: string) => {
    const chat = q.chat.get(id, user.id) as (ShareRow & ChatRow) | undefined
    if (!chat || (chat.project_only && (!chat.project_slug || !q.project.get(chat.project_slug, user.id)))) {
      throw new AppError(404, 'chat_not_found', 'There is no shared-model chat with that ID.')
    }
    return chat
  }
  const reviewWorkspace = (user: User, chatId: string, sessionId?: string) => {
    const chat = findChat(user, chatId)
    if (!review || !chat.available || !chat.project_slug) return null
    const project = requireProject(user, chat.project_slug)
    const checkout = review.projectPath(project.slug)
    const base = project.default_branch
    if (!sessionId) return { path: checkout, base }
    const session = q.worktree.get(sessionId, project.id) as { worktree: string | null } | undefined
    const worktreeParent = join(dirname(dirname(checkout)), 'worktrees', project.slug)
    if (!session?.worktree || dirname(session.worktree) !== worktreeParent || !review.canViewSession(user, sessionId)) {
      throw new AppError(404, 'not_found', 'This session worktree is unavailable.')
    }
    return { path: session.worktree, base }
  }
  const activeGrant = (user: User, shareId: string, projectId: number | null) => {
    const grant = q.share.get(shareId, user.id) as ShareRow | undefined
    if (!grant || (grant.project_only && grant.project_id !== projectId)) throw shareMissing()
    return grant
  }
  const generate = (grant: ShareRow, prompt: string) => agents.request<{
    text: string
    usage?: { totalTokens?: number | null; estimatedCostUsd?: number | null } | null
  }>(grant.admin_username, {
    op: 'sharedModels.complete', model: grant.model, effort: grant.effort, prompt,
  }, 180_000)

  const run = async (chat: ShareRow & ChatRow, id: string, prompt: string) => {
    let reply: string | null = null
    let tokens: number | null = null
    let cost: number | null = null
    try {
      const { text, usage } = await generate(chat, prompt)
      if (q.share.get(chat.id, chat.recipient_id)) {
        reply = text.trim().slice(0, 40_000) || null
        const total = usage?.totalTokens
        const estimate = usage?.estimatedCostUsd
        if (reply && typeof total === 'number' && total >= 0 && Number.isSafeInteger(total)) tokens = total
        if (reply && typeof estimate === 'number' && estimate >= 0 && Number.isFinite(estimate)) cost = estimate
      }
    } catch (err) {
      // Provider diagnostics can contain details about the admin's connection.
      console.error('Shared model completion failed', { share: chat.id, error: err instanceof AppError ? err.code : 'internal' })
    }
    q.finishTurn.run(reply ? 'completed' : 'failed', reply, tokens, cost, id)
  }

  const list = (user: User, projectId: number | null) => ({
    received: (q.received.all(user.id, projectId) as ShareRow[]).map(shareDto),
    sent: user.role === 'admin' ? (q.sent.all(user.id, projectId) as ShareRow[])
      .map((s) => ({ ...shareDto(s), recipientName: s.recipient_name, recipientId: s.recipient_id })) : [],
    chats: (q.owned.all(user.id, projectId) as (ShareRow & ChatRow)[]).map(chatDto),
  })
  const hamasa = (user: User, projectId: number | null) => ({
    chatId: (q.activeHamasa.get(user.id, projectId) as { chat_id: string } | undefined)?.chat_id ?? null,
    models: (q.options.all(user.id) as ShareRow[])
      .filter((s) => !s.project_only || s.project_id === projectId).map(modelOption),
  })
  const post = (user: User, chatId: string, id: string, text: string) => {
    const chat = findChat(user, chatId)
    if (!chat.available) throw shareMissing()
    const existing = q.existingTurn.get(id) as { prompt: string; chat_id: string } | undefined
    if (existing?.chat_id === chatId && existing.prompt === text) return { ok: true }
    if (existing) throw new AppError(409, 'request_exists', 'That request ID is already in use.')
    if (q.working.get(user.id)) throw new AppError(409, 'chat_busy', 'Wait for your shared model to finish replying.')
    rateLimit(`shared-models:${user.id}`, 15, 60_000)
    const prompt = transcript(text, q.context.all(chatId) as Turn[])
    transaction(db, () => {
      q.addTurn.run(id, chatId, text)
      q.touch.run(promptTitle(text), chatId)
    })
    void run(chat, id, prompt).catch((err) => console.error('Saving shared model reply:', err))
    return { ok: true }
  }

  return {
    catalog,
    options: (user: User) => (q.options.all(user.id) as ShareRow[]).map(modelOption),
    selection(user: User, shareId: string) {
      const grant = q.selection.get(shareId, user.id) as ShareRow | undefined
      return grant ? { ...modelOption(grant), projectId: grant.project_id, projectOnly: Boolean(grant.project_only) } : null
    },
    hamasa(user: User, slug?: string) {
      return hamasa(user, slug ? requireProject(user, slug).id : null)
    },
    selectHamasa(user: User, shareId: string | null, slug?: string) {
      const projectId = slug ? requireProject(user, slug).id : null
      const grant = shareId ? activeGrant(user, shareId, projectId) : null
      transaction(db, () => {
        q.clearHamasa.run(user.id, projectId)
        if (projectId !== null && !grant?.project_only) q.clearHamasa.run(user.id, null)
        if (!grant) return
        const existing = q.hamasaChat.get(grant.id) as { chat_id: string } | undefined
        const id = existing?.chat_id ?? randomUUID()
        if (!existing) q.createChat.run(id, grant.id)
        q.selectHamasa.run(grant.id, id)
      })
      return hamasa(user, projectId)
    },
    async complete(user: User, shareId: string, projectId: number | null, prompt: string) {
      const grant = activeGrant(user, shareId, projectId)
      const result = await generate(grant, prompt).catch(() => null)
      activeGrant(user, shareId, projectId)
      const text = result?.text?.trim()
      if (!text) throw new Error('The shared model could not reply.')
      return text
    },
    list: (user: User) => list(user, null),
    listProject(user: User, slug: string) {
      const project = requireProject(user, slug)
      const shares = list(user, project.id)
      const recipients = user.role === 'admin'
        ? q.projectRecipients.all(project.id, user.id) as Pick<User, 'id' | 'username' | 'name'>[]
        : []
      return { ...shares, recipients, archived: Boolean(project.archived) }
    },
    async share(admin: User, selection: Selection) {
      requireAdmin(admin)
      const project = selection.project ? requireProject(admin, selection.project) : null
      requireRecipient(selection.recipientId, admin, project)
      const offered = await validateModel(admin, selection.model, selection.effort)
      requireAdmin(admin)
      const current = project ? requireProject(admin, project.slug) : null
      if (current?.id !== project?.id) throw new AppError(404, 'not_found', 'There is no such project.')
      requireRecipient(selection.recipientId, admin, current)
      const id = randomUUID()
      const { changes } = q.insert.run(id, admin.id, selection.recipientId, offered.value,
        selection.name || offered.displayName, offered.group, selection.effort, project?.id ?? null, project ? 1 : 0)
      if (!changes) throw duplicateShare(!!project)
      return shareDto(q.share.get(id, selection.recipientId) as ShareRow)
    },
    async edit(admin: User, id: string, updates: Partial<ModelSettings>) {
      const previous = editable(admin, id)
      const model = updates.model ?? previous.model
      const effort = updates.effort === undefined ? (model === previous.model ? previous.effort : null) : updates.effort
      const selectionChanged = model !== previous.model || effort !== previous.effort
      const offered = selectionChanged || updates.name === '' ? await validateModel(admin, model, effort) : null
      const current = editable(admin, id)
      if (current.model !== previous.model || current.effort !== previous.effort || current.name !== previous.name || current.provider !== previous.provider) {
        throw new AppError(409, 'share_changed', 'This shared model changed while you were editing. Open it again to see the latest settings.')
      }
      const name = updates.name === '' ? offered?.displayName ?? previous.name : updates.name ?? previous.name
      const { changes } = q.edit.run(model, name, offered?.group ?? previous.provider, effort, id, admin.id)
      if (!changes) throw duplicateShare(!!previous.project_only)
      return shareDto(editable(admin, id))
    },
    revoke(admin: User, id: string) {
      requireAdmin(admin)
      if (!q.revoke.run(id, admin.id).changes) throw shareMissing()
      return { ok: true }
    },
    createChat(user: User, shareId: string, slug?: string, firstMessage?: string) {
      const project = slug ? requireProject(user, slug) : null
      const grant = q.share.get(shareId, user.id) as ShareRow | undefined
      if (!grant || grant.project_id !== (project?.id ?? null)) throw shareMissing()
      const id = randomUUID()
      q.createChat.run(id, shareId)
      try {
        if (firstMessage) post(user, id, randomUUID(), firstMessage)
      } catch (err) {
        q.discardChat.run(id)
        throw err
      }
      return { id }
    },
    getChat(user: User, id: string) {
      const chat = findChat(user, id)
      return { chat: chatDto(chat), turns: q.turns.all(id) as Turn[], usage: q.usage.get(id) as SessionUsage }
    },
    async changes(user: User, id: string, sessionId?: string, file?: string): Promise<ReviewChanges> {
      const empty = { files: [], diff: null, truncated: false }
      const workspace = reviewWorkspace(user, id, sessionId)
      if (!workspace) return empty
      const changes = await agents.request<ReviewChanges>(user.username, { op: 'git.reviewChanges', ...workspace, file }, 35_000).catch(() => {
        throw new AppError(409, 'review_unavailable', 'Cannot read changes from this workspace right now.')
      })
      return reviewWorkspace(user, id, sessionId)?.path === workspace.path ? changes : empty
    },
    async limits(user: User, id: string): Promise<{ windows: SharedLimitWindow[] }> {
      const chat = findChat(user, id)
      if (!chat.available) return { windows: [] }
      const snapshot = await agents.request<T3LimitsResponse>(chat.admin_username, { op: 't3.usage.limits' }, 35_000).catch(() => null)
      const current = findChat(user, id)
      const windows = current.available && current.model === chat.model && snapshot?.connected && Array.isArray(snapshot.accounts)
        ? sharedLimitWindows(snapshot.accounts, chat.model)
        : []
      return { windows }
    },
    post,
  }
}

export type SharedModelsService = ReturnType<typeof sharedModelsService>
