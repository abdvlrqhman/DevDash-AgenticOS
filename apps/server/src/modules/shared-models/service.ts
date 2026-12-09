import { randomUUID } from 'node:crypto'
import { transaction, type Db } from '../../core/db.ts'
import { AppError, rateLimit } from '../../core/http.ts'
import type { AgentsService } from '../agents/service.ts'
import type { User } from '../auth/repo.ts'
import { promptTitle } from '../claude/service.ts'

type CatalogModel = { value: string; displayName: string; group: string; supportedEffortLevels: string[] }
type ShareRow = {
  id: string; admin_id: number; admin_username: string; admin_name: string; recipient_id: number; recipient_name: string
  model: string; name: string; provider: string; effort: string | null; available: 0 | 1
}
type ChatRow = { chat_id: string; title: string | null; updated_at: number }
type Turn = { id: string; prompt: string; reply: string | null; status: 'working' | 'completed' | 'failed' }
type Selection = { model: string; name?: string; effort: string | null; recipientId: number }

const shareDto = (s: ShareRow) => ({
  id: s.id, name: s.name, model: s.model, provider: s.provider, effort: s.effort, available: Boolean(s.available),
  adminName: s.admin_name,
})
const chatDto = (s: ShareRow & ChatRow) => ({
  id: s.chat_id, title: s.title ?? 'New chat', updatedAt: s.updated_at, share: shareDto(s),
})

const shareMissing = () => new AppError(404, 'share_not_found', 'This shared model is unavailable.')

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

export function sharedModelsService(db: Db, agents: Pick<AgentsService, 'request'>) {
  const available = "s.revoked_at is null and a.disabled_at is null and a.role = 'admin' and r.disabled_at is null"
  const fields = `s.*, a.username as admin_username, a.name as admin_name, r.name as recipient_name, (${available}) as available`
  const users = 'join users a on a.id = s.admin_id join users r on r.id = s.recipient_id'
  const shares = `select ${fields} from shared_models s ${users}`
  const chats = `select ${fields}, c.id as chat_id, c.title, c.updated_at from shared_model_chats c join shared_models s on s.id = c.share_id ${users}`
  const q = {
    received: db.prepare(`${shares} where s.recipient_id = ? and ${available} order by s.created_at desc, s.name`),
    sent: db.prepare(`${shares} where s.admin_id = ? and ${available} order by s.created_at desc, r.name`),
    owned: db.prepare(`${chats} where s.recipient_id = ? order by c.updated_at desc, c.rowid desc`),
    chat: db.prepare(`${chats} where c.id = ? and s.recipient_id = ?`),
    share: db.prepare(`${shares} where s.id = ? and s.recipient_id = ? and ${available}`),
    recipient: db.prepare('select 1 from users where id = ? and disabled_at is null'),
    admin: db.prepare("select 1 from users where id = ? and role = 'admin' and disabled_at is null"),
    insert: db.prepare(`insert into shared_models(id, admin_id, recipient_id, model, name, provider, effort)
      values (?, ?, ?, ?, ?, ?, ?) on conflict do nothing`),
    revoke: db.prepare('update shared_models set revoked_at = unixepoch() where id = ? and admin_id = ? and revoked_at is null'),
    createChat: db.prepare('insert into shared_model_chats(id, share_id) values (?, ?)'),
    touch: db.prepare('update shared_model_chats set title = coalesce(title, ?), updated_at = unixepoch() where id = ?'),
    turns: db.prepare('select id, prompt, reply, status from shared_model_turns where chat_id = ? order by rowid'),
    context: db.prepare(`select prompt, reply from shared_model_turns where chat_id = ? and status = 'completed' order by rowid desc limit 16`),
    existingTurn: db.prepare('select prompt, chat_id from shared_model_turns where id = ?'),
    working: db.prepare(`select 1 from shared_model_turns t join shared_model_chats c on c.id = t.chat_id
      join shared_models s on s.id = c.share_id where s.recipient_id = ? and t.status = 'working' limit 1`),
    addTurn: db.prepare("insert into shared_model_turns(id, chat_id, prompt, status) values (?, ?, ?, 'working')"),
    finishTurn: db.prepare("update shared_model_turns set status = ?, reply = ? where id = ? and status = 'working'"),
  }
  db.exec("update shared_model_turns set status = 'failed' where status = 'working'")

  const requireAdmin = (user: User) => {
    if (user.role !== 'admin' || !q.admin.get(user.id)) throw new AppError(403, 'forbidden', 'Admins only.')
  }
  const catalog = async (user: User, model?: string) => {
    requireAdmin(user)
    const { models } = await agents.request<{ models: CatalogModel[] }>(user.username, { op: 'sharedModels.catalog', ...(model && { model }) }, 90_000)
    return models.map(({ value, displayName, group, supportedEffortLevels }) => ({
      value, displayName, group, supportedEffortLevels,
    }))
  }
  const findChat = (user: User, id: string) => {
    const chat = q.chat.get(id, user.id) as (ShareRow & ChatRow) | undefined
    if (!chat) throw new AppError(404, 'chat_not_found', 'There is no shared-model chat with that ID.')
    return chat
  }
  const run = async (chat: ShareRow & ChatRow, id: string, prompt: string) => {
    let reply: string | null = null
    try {
      const { text } = await agents.request<{ text: string }>(chat.admin_username, {
        op: 'sharedModels.complete', model: chat.model, effort: chat.effort, prompt,
      }, 180_000)
      if (q.share.get(chat.id, chat.recipient_id)) reply = text.trim().slice(0, 40_000) || null
    } catch (err) {
      // Provider diagnostics can contain details about the admin's connection.
      console.error('Shared model completion failed', { share: chat.id, error: err instanceof AppError ? err.code : 'internal' })
    }
    q.finishTurn.run(reply ? 'completed' : 'failed', reply, id)
  }

  return {
    catalog,
    list(user: User) {
      return {
        received: (q.received.all(user.id) as ShareRow[]).map(shareDto),
        sent: user.role === 'admin' ? (q.sent.all(user.id) as ShareRow[])
          .map((s) => ({ ...shareDto(s), recipientName: s.recipient_name })) : [],
        chats: (q.owned.all(user.id) as (ShareRow & ChatRow)[]).map(chatDto),
      }
    },
    async share(admin: User, selection: Selection) {
      requireAdmin(admin)
      if (selection.recipientId === admin.id || !q.recipient.get(selection.recipientId)) {
        throw new AppError(400, 'bad_recipient', 'Choose an active team member.')
      }
      const offered = (await catalog(admin, selection.model)).find((model) => model.value === selection.model)
      if (!offered) throw new AppError(400, 'bad_model', 'Choose a shareable model from your connected T3 Code providers.')
      if (selection.effort && !offered.supportedEffortLevels.includes(selection.effort)) {
        throw new AppError(400, 'bad_effort', 'Choose a thinking level offered by this model.')
      }
      requireAdmin(admin)
      if (!q.recipient.get(selection.recipientId)) throw new AppError(400, 'bad_recipient', 'Choose an active team member.')
      const id = randomUUID()
      const { changes } = q.insert.run(id, admin.id, selection.recipientId, offered.value,
        selection.name || offered.displayName, offered.group, selection.effort)
      if (!changes) throw new AppError(409, 'already_shared', 'This model and thinking level are already shared with this member.')
      return shareDto(q.share.get(id, selection.recipientId) as ShareRow)
    },
    revoke(admin: User, id: string) {
      requireAdmin(admin)
      if (!q.revoke.run(id, admin.id).changes) throw shareMissing()
      return { ok: true }
    },
    createChat(user: User, shareId: string) {
      if (!q.share.get(shareId, user.id)) throw shareMissing()
      const id = randomUUID()
      q.createChat.run(id, shareId)
      return { id }
    },
    getChat(user: User, id: string) {
      const chat = findChat(user, id)
      return { chat: chatDto(chat), turns: q.turns.all(id) as Turn[] }
    },
    post(user: User, chatId: string, id: string, text: string) {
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
    },
  }
}

export type SharedModelsService = ReturnType<typeof sharedModelsService>
