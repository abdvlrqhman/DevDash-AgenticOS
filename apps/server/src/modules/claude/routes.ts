import { Hono } from 'hono'
import { z } from 'zod'
import { AppError, json, query } from '../../core/http.ts'
import type { AuthEnv, authMiddleware } from '../auth/routes.ts'
import type { User } from '../auth/repo.ts'
import { validTz } from '../../core/schedule.ts'
import type { TokenWindow } from './tokens.ts'
import { ADVISORS, GUEST_CAPS, HARNESSES, PERMISSION_MODES, type ClaudeService } from './service.ts'

const MB = 1024 * 1024
const ImageInput = z.object({
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
  data: z.string().max(7 * MB), // base64 of up to ~5 MB
})
const Images = z.array(ImageInput).max(6).default([])
const Files = z.array(z.object({
  name: z.string().min(1).max(255),
  mediaType: z.string().max(120),
  data: z.string().max(14 * MB), // base64 of up to 10 MB
})).max(6).default([])
const Model = z.string().max(160).nullable()
const Harness = z.enum(HARNESSES)
/**
 * Claude Code's levels, or another agent's model's own (OpenCode's variants: "minimal", "high"…; Codex's "persistent"):
 * the service checks them against the model.
 */
const Effort = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,39}$/i).nullable()
const Mode = z.enum(PERMISSION_MODES)
const Size = z.number().int().min(10).max(500)

const CreateInput = z.object({
  prompt: z.string().max(200_000).default(''),
  images: Images,
  cwd: z.string().max(500).default('~'),
  harness: Harness.default('claude'),
  profile: z.string().max(21).default('default'),
  model: Model.default(null),
  effort: Effort.default(null),
  permissionMode: Mode.default('bypassPermissions'),
  mode: z.enum(['chat', 'cli']).default('chat'),
  project: z.string().max(40).optional(),
  worktree: z.boolean().optional(),
  cols: Size.optional(),
  rows: z.number().int().min(4).max(200).optional(),
  // Left out: the project's default for new sessions.
  shared: z.boolean().optional(),
  sharedCanSend: z.boolean().optional(),
})
// Big files are uploaded beforehand in pieces (POST /sessions/:id/uploads) and named here.
const UploadId = z.string().regex(/^[a-f0-9]{16,64}$/)
const Uploads = z.array(z.object({ upload: UploadId, name: z.string().min(1).max(255), size: z.number().int().min(0) })).max(6).default([])
const PIECE = 32 * MB // Cloudflare caps a request at 100 MB, so a big attachment arrives in pieces.
// newConversation: the owner's choice after the agent couldn't reopen the earlier one (claude.send), sent in a new one.
// uuid: the page's own id for the message, the same when it sends it again after a failure: delivered once.
const SendInput = z.object({ text: z.string().max(200_000), images: Images, files: Files, uploads: Uploads, newConversation: z.boolean().optional(), uuid: z.uuid().optional() })
  .refine((v) => v.text.trim() || v.images.length || v.files.length || v.uploads.length, 'Write a message or attach a file')
const AnswerInput = z.object({
  requestId: z.uuid(),
  result: z.discriminatedUnion('behavior', [
    z.object({ behavior: z.literal('allow'), updatedInput: z.record(z.string(), z.unknown()).optional(), updatedPermissions: z.array(z.unknown()).optional() }),
    z.object({ behavior: z.literal('deny'), message: z.string().max(5000), interrupt: z.boolean().optional() }),
  ]),
})
const PatchInput = z.object({
  title: z.string().max(120).optional(),
  shared: z.boolean().optional(),
  sharedCanSend: z.boolean().optional(),
  archived: z.boolean().optional(),
  model: Model.optional(),
  effort: Effort.optional(),
  permissionMode: Mode.optional(),
  fastMode: z.boolean().optional(),
  advisorModel: z.enum(ADVISORS).nullable().optional(),
  fullContext: z.boolean().optional(),
  remoteControl: z.boolean().optional(),
  reachTailnet: z.boolean().optional(),
  tailnetMcp: z.string().max(300).nullable().optional(),
  tailnetMcps: z.array(z.object({ name: z.string().max(60), url: z.string().max(300) })).max(8).nullable().optional(),
})
const SharingInput = z.object({
  audience: z.enum(['private', 'everyone', 'people']),
  everyoneCanSend: z.boolean().optional(),
  // full: their messages run with the owner's access (only for people named here); otherwise the owner approves that.
  people: z.array(z.object({ id: z.number().int().positive(), canSend: z.boolean(), full: z.boolean().optional() })).max(200).optional(),
  // What teammates' requests may use without asking the owner; null: the owner's default for the project.
  caps: z.array(z.enum(GUEST_CAPS)).max(GUEST_CAPS.length).nullable().optional(),
})
const ModeInput = z.object({ mode: z.enum(['chat', 'cli']), cols: Size.default(100), rows: z.number().int().min(4).max(200).default(30) })
const DefaultsInput = z.object({
  harness: Harness.default('claude'), profile: z.string().max(21), model: Model, effort: Effort, permission_mode: Mode, open_in: z.enum(['chat', 'cli']),
})

/** `mention`: "@codex review the last commit" typed in a session hands it to that agent (delegation); null: not one. */
export function claudeRoutes(claude: ClaudeService, mw: ReturnType<typeof authMiddleware>, mention?: (user: User, id: string, text: string) => Promise<string | null>) {
  return new Hono<AuthEnv>()
    .use(mw.requireUser)
    .get('/sessions', query(z.object({ archived: z.enum(['0', '1']).default('0') })), (c) =>
      c.json({ sessions: claude.list(c.get('user'), c.req.valid('query').archived === '1') }))
    .get('/projects/:slug/guest-caps', (c) => c.json(claude.projectCaps(c.get('user'), c.req.param('slug'))))
    .put('/projects/:slug/guest-caps', json(z.object({ caps: z.array(z.enum(GUEST_CAPS)).max(GUEST_CAPS.length) })), (c) =>
      c.json(claude.setProjectCaps(c.get('user'), c.req.param('slug'), c.req.valid('json').caps)))
    .get('/projects/:slug/sessions', query(z.object({ archived: z.enum(['0', '1']).default('0') })), (c) =>
      c.json(claude.inProject(c.get('user'), c.req.param('slug'), c.req.valid('query').archived === '1')))
    .post('/sessions', json(CreateInput), async (c) => {
      await claude.checkEffort(c.get('user'), c.req.valid('json'))
      return c.json({ session: await claude.create(c.get('user'), c.req.valid('json'), { byHand: true }) })
    })
    .get('/sessions/:id', async (c) => c.json(await claude.get(c.get('user'), c.req.param('id'))))
    .patch('/sessions/:id', json(PatchInput), async (c) => c.json({ session: await claude.update(c.get('user'), c.req.param('id'), c.req.valid('json')) }))
    .get('/sessions/:id/messages', query(z.object({ before: z.string().max(64).optional() })), async (c) =>
      c.json(await claude.history(c.get('user'), c.req.param('id'), c.req.valid('query').before)))
    .get('/sessions/:id/usage', (c) => c.json({ usage: claude.sessionUsage(c.get('user'), c.req.param('id')) }))
    .get('/sessions/:id/limits', async (c) => c.json({ usage: await claude.sessionLimits(c.get('user'), c.req.param('id')) }))
    // By the Agent step's tool_use id, or by a background task's id (which is its subagent's id).
    .get('/sessions/:id/subagent', query(z.object({ toolUseId: z.string().min(1).max(100).optional(), agentId: z.string().regex(/^[\w-]{1,64}$/).optional() })
      .refine((q) => !!(q.toolUseId || q.agentId), 'toolUseId or agentId is required')), async (c) =>
      c.json(await claude.subagent(c.get('user'), c.req.param('id'), c.req.valid('query'))))
    .post('/sessions/:id/subagent/message', json(z.object({ agentId: z.string().regex(/^[\w-]{1,64}$/), text: z.string().trim().min(1).max(20_000) })), async (c) => {
      const { agentId, text } = c.req.valid('json')
      return c.json({ uuid: await claude.messageSubagent(c.get('user'), c.req.param('id'), agentId, text) })
    })
    .post('/sessions/:id/tasks/:taskId/stop', async (c) => {
      await claude.stopTask(c.get('user'), c.req.param('id'), c.req.param('taskId'))
      return c.json({ ok: true })
    })
    .post('/sessions/:id/messages', json(SendInput), async (c) => {
      const { text, images, files, uploads, newConversation, uuid } = c.req.valid('json')
      // /model and /effort are run here (claude.command), not sent to Claude; so is an @agent hand-over.
      const done = !images.length && !files.length && !uploads.length
        ? await claude.command(c.get('user'), c.req.param('id'), text) ?? await mention?.(c.get('user'), c.req.param('id'), text) ?? null
        : null
      const sent: { uuid: string | null; command: string | null } = done
        ? { uuid: null, command: done }
        : { uuid: await claude.send(c.get('user'), c.req.param('id'), text, images, files, uploads, { typed: true, newConversation, uuid }), command: null }
      return c.json(sent)
    })
    .post('/sessions/:id/uploads', query(z.object({ upload: UploadId, name: z.string().min(1).max(255), offset: z.coerce.number().int().min(0), total: z.coerce.number().int().min(1) })), async (c) => {
      const data = Buffer.from(await c.req.arrayBuffer())
      if (data.length > PIECE) throw new AppError(400, 'too_big', 'Upload pieces must be 32 MB or smaller.')
      return c.json(await claude.uploadPiece(c.get('user'), c.req.param('id'), c.req.valid('query'), data))
    })
    .get('/sessions/:id/files', query(z.object({ q: z.string().max(200).default('') })), async (c) =>
      c.json(await claude.files(c.get('user'), c.req.param('id'), c.req.valid('query').q)))
    .post('/sessions/:id/join', (c) => {
      claude.askToJoin(c.get('user'), c.req.param('id'))
      return c.json({ ok: true })
    })
    .put('/sessions/:id/sharing', json(SharingInput), (c) => c.json(claude.setSharing(c.get('user'), c.req.param('id'), c.req.valid('json'))))
    .put('/sessions/:id/writers/:userId', json(z.object({ allowed: z.boolean() })), (c) =>
      c.json(claude.setWriter(c.get('user'), c.req.param('id'), Number(c.req.param('userId')), c.req.valid('json').allowed)))
    .get('/sessions/:id/comments', (c) => c.json(claude.comments(c.get('user'), c.req.param('id'))))
    .post('/sessions/:id/comments', json(z.object({ body: z.string().trim().min(1).max(5000) })), (c) =>
      c.json({ comment: claude.comment(c.get('user'), c.req.param('id'), c.req.valid('json').body) }))
    .post('/sessions/:id/answer', json(AnswerInput), async (c) => {
      const { requestId, result } = c.req.valid('json')
      await claude.answer(c.get('user'), c.req.param('id'), requestId, result)
      return c.json({ ok: true })
    })
    // The Stop button: it stays stopped until they write in it again or press Resume.
    .post('/sessions/:id/interrupt', async (c) => {
      await claude.interrupt(c.get('user'), c.req.param('id'), { hold: true })
      return c.json({ ok: true })
    })
    .post('/sessions/:id/resume', async (c) => c.json({ session: await claude.resume(c.get('user'), c.req.param('id')) }))
    .post('/sessions/:id/queued/discard', async (c) => c.json({ session: await claude.discardQueued(c.get('user'), c.req.param('id')) }))
    .post('/sessions/:id/mode', json(ModeInput), async (c) => {
      const { mode, cols, rows } = c.req.valid('json')
      return c.json({ session: await claude.switchMode(c.get('user'), c.req.param('id'), mode, cols, rows) })
    })
    .get('/commands', query(z.object({ profile: z.string().max(21).default('default'), harness: Harness.default('claude') })), async (c) =>
      c.json(await claude.commands(c.get('user'), c.req.valid('query').profile, c.req.valid('query').harness)))
    .get('/profiles', async (c) => c.json(await claude.profiles(c.get('user'))))
    .get('/tokens', query(z.object({ days: z.enum(['7', '30', '90', '365']).transform((d) => Number(d) as TokenWindow), tz: z.string().max(64).refine(validTz).default('UTC') })), (c) => {
      const { days, tz } = c.req.valid('query')
      return c.json({ usage: claude.tokens(c.get('user'), days, tz) })
    })
    .get('/usage/:profile', query(z.object({ harness: Harness.default('claude') })), async (c) =>
      c.json({ usage: await claude.usage(c.get('user'), c.req.param('profile'), c.req.valid('query').harness) }))
    .post('/signin-callback', json(z.object({ url: z.string().min(1).max(4000) })), async (c) => c.json(await claude.finishSignIn(c.get('user'), c.req.valid('json').url)))
    .post('/profiles', json(z.object({ name: z.string().max(21), harness: Harness.default('claude') })), async (c) => {
      await claude.createProfile(c.get('user'), c.req.valid('json').name, c.req.valid('json').harness)
      return c.json({ ok: true })
    })
    // Retiring an OpenCode or Codex profile: what still uses it (for the confirmation), then removing it.
    .get('/profiles/:name/use', query(z.object({ harness: Harness })), (c) =>
      c.json(claude.profileUse(c.get('user'), c.req.valid('query').harness, c.req.param('name'))))
    .delete('/profiles/:name', query(z.object({ harness: Harness })), async (c) =>
      c.json(await claude.removeProfile(c.get('user'), c.req.valid('query').harness, c.req.param('name'))))
    .get('/memory', async (c) => c.json({ health: await claude.memoryHealth(c.get('user')) }))
    .post('/memory/restart', async (c) => {
      await claude.restartMemory(c.get('user'))
      return c.json({ ok: true })
    })
    .put('/profiles/:name/memory', json(z.object({ enabled: z.boolean() })), async (c) => {
      return c.json(await claude.setMemory(c.get('user'), c.req.param('name'), c.req.valid('json').enabled))
    })
    .put('/defaults', json(DefaultsInput), async (c) => c.json({ defaults: await claude.saveDefaults(c.get('user'), c.req.valid('json')) }))
    // "Let teammates and automations use my Codex (Antigravity) sessions" (claude/service.ts ownerOnly).
    .put('/agents/:harness/open', json(z.object({ open: z.boolean() })), (c) =>
      c.json(claude.setOpen(c.get('user'), c.req.param('harness') as z.infer<typeof Harness>, c.req.valid('json').open)))
}
