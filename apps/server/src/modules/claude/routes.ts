import { Hono } from 'hono'
import { z } from 'zod'
import { AppError, json, query } from '../../core/http.ts'
import type { AuthEnv, authMiddleware } from '../auth/routes.ts'
import { ADVISORS, EFFORTS, GUEST_CAPS, HARNESSES, PERMISSION_MODES, type ClaudeService } from './service.ts'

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
const ModelId = z.string().max(160)
const Model = ModelId.nullable()
const Harness = z.enum(HARNESSES)
const Effort = z.string().min(1).max(160).nullable()
const initialEffortAllowed = (input: { harness: string; effort: string | null }) =>
  input.harness === 't3code' || input.effort === null || (EFFORTS as readonly string[]).includes(input.effort)
const unknownEffort = { message: 'Unknown effort level.', path: ['effort'] }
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
}).refine(initialEffortAllowed, unknownEffort)
// Big files are uploaded beforehand in pieces (POST /sessions/:id/uploads) and named here.
const UploadId = z.string().regex(/^[a-f0-9]{16,64}$/)
const Uploads = z.array(z.object({ upload: UploadId, name: z.string().min(1).max(255), size: z.number().int().min(0) })).max(6).default([])
const PIECE = 32 * MB // Cloudflare caps a request at 100 MB, so a big attachment arrives in pieces.
const SendInput = z.object({ text: z.string().max(200_000), images: Images, files: Files, uploads: Uploads })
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
}).refine(initialEffortAllowed, unknownEffort)

const T3PriceOverrideSchema = z.object({
  inputCostPerMillionTokens: z.number().min(0).max(1_000_000),
  outputCostPerMillionTokens: z.number().min(0).max(1_000_000),
  cacheReadCostPerMillionTokens: z.number().min(0).max(1_000_000).optional(),
  cacheWriteCostPerMillionTokens: z.number().min(0).max(1_000_000).optional(),
})

const T3PricingBody = z.object({
  priceOverrides: z.record(z.string().trim().min(1).max(200), T3PriceOverrideSchema.nullable()).optional(),
  modelAliases: z.record(z.string().trim().min(1).max(200), z.string().trim().min(1).max(200).nullable()).optional(),
})

const T3ResetCreditBody = z.union([
  z.object({ instanceId: z.string().trim().min(1).max(120), creditId: z.string().trim().min(1).max(200).optional() }),
  z.object({
    sourceId: z.string().trim().min(1).max(120),
    accountId: z.string().trim().min(1).max(200),
    creditId: z.string().trim().min(1).max(200),
  }),
])

export function claudeRoutes(claude: ClaudeService, mw: ReturnType<typeof authMiddleware>) {
  return new Hono<AuthEnv>()
    .use(mw.requireUser)
    .get('/sessions', query(z.object({ archived: z.enum(['0', '1']).default('0') })), (c) =>
      c.json({ sessions: claude.list(c.get('user'), c.req.valid('query').archived === '1') }))
    .get('/projects/:slug/guest-caps', (c) => c.json(claude.projectCaps(c.get('user'), c.req.param('slug'))))
    .put('/projects/:slug/guest-caps', json(z.object({ caps: z.array(z.enum(GUEST_CAPS)).max(GUEST_CAPS.length) })), (c) =>
      c.json(claude.setProjectCaps(c.get('user'), c.req.param('slug'), c.req.valid('json').caps)))
    .get('/projects/:slug/sessions', query(z.object({ archived: z.enum(['0', '1']).default('0') })), (c) =>
      c.json(claude.inProject(c.get('user'), c.req.param('slug'), c.req.valid('query').archived === '1')))
    .post('/sessions', json(CreateInput), async (c) => c.json({ session: await claude.create(c.get('user'), c.req.valid('json')) }))
    .get('/sessions/:id', async (c) => c.json(await claude.get(c.get('user'), c.req.param('id'))))
    .patch('/sessions/:id', json(PatchInput), async (c) => c.json({ session: await claude.update(c.get('user'), c.req.param('id'), c.req.valid('json')) }))
    .get('/sessions/:id/messages', query(z.object({ before: z.string().max(64).optional() })), async (c) =>
      c.json(await claude.history(c.get('user'), c.req.param('id'), c.req.valid('query').before)))
    .get('/sessions/:id/usage', async (c) => c.json({ usage: await claude.sessionUsage(c.get('user'), c.req.param('id')) }))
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
      const { text, images, files, uploads } = c.req.valid('json')
      // /model and /effort are run here (claude.command), not sent to Claude.
      const done = !images.length && !files.length && !uploads.length ? await claude.command(c.get('user'), c.req.param('id'), text) : null
      const sent: { uuid: string | null; command: string | null } = done
        ? { uuid: null, command: done }
        : { uuid: await claude.send(c.get('user'), c.req.param('id'), text, images, files, uploads, { typed: true }), command: null }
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
    .post('/sessions/:id/interrupt', async (c) => {
      await claude.interrupt(c.get('user'), c.req.param('id'))
      return c.json({ ok: true })
    })
    .post('/sessions/:id/mode', json(ModeInput), async (c) => {
      const { mode, cols, rows } = c.req.valid('json')
      return c.json({ session: await claude.switchMode(c.get('user'), c.req.param('id'), mode, cols, rows) })
    })
    .get('/commands', query(z.object({ profile: z.string().max(21).default('default'), harness: Harness.default('claude'), model: ModelId.optional(), supervisor: z.literal('true').optional() })), async (c) => {
      const { profile, harness, model, supervisor } = c.req.valid('query')
      return c.json(await claude.commands(c.get('user'), profile, harness, model, supervisor === 'true'))
    })
    .get('/profiles', query(z.object({ refresh: z.enum(['true', 'false']).optional() })), async (c) =>
      c.json(await claude.profiles(c.get('user'), c.req.valid('query').refresh === 'true')))
    .get('/usage/:profile', async (c) => c.json({ usage: await claude.usage(c.get('user'), c.req.param('profile')) }))
    .post('/signin-callback', json(z.object({ url: z.string().min(1).max(4000) })), async (c) => c.json(await claude.finishSignIn(c.get('user'), c.req.valid('json').url)))
    .post('/t3/connect', async (c) => c.json(await claude.connectT3(c.get('user'))))
    .post('/t3/pool/sync', async (c) => c.json(await claude.syncT3Pool(c.get('user'))))
    .get('/pool/settings', async c => c.json(await claude.poolSettings(c.get('user'))))
    .patch('/pool/settings', json(z.discriminatedUnion('action', [
      z.object({ action: z.literal('strategy'), value: z.enum(['round-robin', 'fill-first', 'weighted-round-robin']) }),
      z.object({ action: z.literal('weight'), id: z.string().regex(/^[0-9a-f]{16}$/), value: z.number().int().min(0).max(1000000) }),
      z.object({ action: z.literal('priority'), id: z.string().regex(/^[0-9a-f]{16}$/), value: z.number().int().min(-10000).max(10000) }),
      z.object({ action: z.literal('remove'), id: z.string().regex(/^[0-9a-f]{16}$/) }),
    ])), async c => c.json(await claude.changePoolSetting(c.get('user'), c.req.valid('json'))))
    .get('/pool/limits', query(z.object({ refresh: z.literal('true').optional() })), async (c) =>
      c.json(await claude.poolUsageLimits(c.get('user'), c.req.valid('query').refresh === 'true')))
    .get('/pool/tokens', query(z.object({ period: z.enum(['day', 'week', 'month', 'quarter']), tz: z.string().max(100) })), async (c) => {
      const { period, tz } = c.req.valid('query')
      return c.json(await claude.poolUsageTokens(c.get('user'), period, tz))
    })
    .post('/t3/disconnect', async (c) => c.json(await claude.disconnectT3(c.get('user'))))
    .get(
      '/t3/usage/limits',
      query(z.object({ refresh: z.enum(['true', 'false']).optional() })),
      async (c) => c.json(await claude.t3UsageLimits(c.get('user'), c.req.valid('query').refresh === 'true')),
    )
    .get(
      '/t3/usage/summary',
      query(z.object({
        period: z.enum(['day', 'week', 'month', 'quarter']).default('month'),
        tz: z.string().max(100).default('UTC'),
        refresh: z.enum(['true', 'false']).optional(),
      })),
      async (c) => {
        const q = c.req.valid('query')
        return c.json(await claude.t3UsageSummary(c.get('user'), { period: q.period, timeZone: q.tz, refresh: q.refresh === 'true' }))
      },
    )
    .post('/t3/usage/rates/refresh', async (c) => c.json(await claude.t3RefreshUsageRates(c.get('user'))))
    .put('/t3/usage/pricing', json(T3PricingBody), async (c) => c.json(await claude.t3SaveUsagePricing(c.get('user'), c.req.valid('json'))))
    .post('/t3/usage/reset-credit', json(T3ResetCreditBody), async (c) => c.json(await claude.t3ConsumeResetCredit(c.get('user'), c.req.valid('json'))))
    .post('/profiles', json(z.object({ name: z.string().max(21), harness: Harness.default('claude') })), async (c) => {
      await claude.createProfile(c.get('user'), c.req.valid('json').name, c.req.valid('json').harness)
      return c.json({ ok: true })
    })
    .get('/memory', async (c) => c.json({ health: await claude.memoryHealth(c.get('user')) }))
    .post('/memory/restart', async (c) => {
      await claude.restartMemory(c.get('user'))
      return c.json({ ok: true })
    })
    .put('/profiles/:name/memory', json(z.object({ enabled: z.boolean() })), async (c) => {
      return c.json(await claude.setMemory(c.get('user'), c.req.param('name'), c.req.valid('json').enabled))
    })
    .put('/defaults', json(DefaultsInput), async (c) => c.json({ defaults: await claude.saveDefaults(c.get('user'), c.req.valid('json')) }))
}
