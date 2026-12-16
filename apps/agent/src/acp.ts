// The Agent Client Protocol (agentclientprotocol.com, protocol version 1): how DevDash drives coding agents other than
// Claude Code (OpenCode today; Gemini CLI, Codex, Goose and others speak it too). JSON-RPC 2.0 over the agent's
// stdin/stdout, one message per line. DevDash is the client: it opens sessions, sends prompts and answers permission
// requests. It offers the agent no file system or terminal of its own: the agent works with its own tools, as the member.
//
// What the agent reports is turned into the same messages Claude Code's SDK sends (assistant/user/result, stream_event
// deltas), because that is the transcript format the server and the web already store and show.
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

export const PROTOCOL_VERSION = 1

type Handlers = {
  notify: (method: string, params: Record<string, unknown>) => void
  /** Requests the agent makes of DevDash (permission questions); anything else is answered "method not found". */
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>
}
type Message = { jsonrpc?: string; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code?: number; message?: string } }

/** One JSON-RPC connection to an agent process. */
export class Rpc {
  private next = 1
  private calls = new Map<number | string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  closed = false
  private child: ChildProcess
  private on: Handlers

  constructor(child: ChildProcess, on: Handlers) {
    this.child = child
    this.on = on
    createInterface({ input: child.stdout! }).on('line', (line) => this.receive(line))
    child.stdin?.on('error', () => {}) // it died: its exit event below says so
    child.on('exit', () => {
      this.closed = true
      for (const c of this.calls.values()) c.reject(new Error('The agent stopped.'))
      this.calls.clear()
    })
  }

  receive(line: string) {
    let m: Message
    try {
      m = JSON.parse(line) as Message
    } catch {
      return // not protocol: a stray log line
    }
    if (m.method && m.id !== undefined) {
      const id = m.id
      this.on.request(m.method, m.params ?? {}).then(
        (result) => this.write({ jsonrpc: '2.0', id, result: result ?? null }),
        (err: Error & { code?: number }) => this.write({ jsonrpc: '2.0', id, error: { code: err.code ?? -32603, message: err.message } }),
      )
    } else if (m.method) {
      this.on.notify(m.method, m.params ?? {})
    } else if (m.id !== undefined) {
      const c = this.calls.get(m.id)
      if (!c) return
      this.calls.delete(m.id)
      if (m.error) c.reject(new Error(m.error.message || `The agent answered with error ${m.error.code ?? ''}`.trim()))
      else c.resolve(m.result)
    }
  }

  request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The agent stopped.'))
    const id = this.next++
    return new Promise<T>((resolve, reject) => {
      this.calls.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: Record<string, unknown>) {
    this.write({ jsonrpc: '2.0', method, params })
  }

  private write(m: Message) {
    if (!this.closed && this.child.stdin?.writable) this.child.stdin.write(`${JSON.stringify(m)}\n`)
  }
}

/** "Method not found", for what DevDash doesn't offer agents (fs/*, terminal/*). */
export const notFound = (method: string) => Object.assign(new Error(`DevDash does not offer ${method}`), { code: -32601 })

// ---- From ACP's session updates to Claude Code's message shapes ----------------------------------------------------

export type ToolCall = {
  toolCallId: string
  title?: string
  /** The agent's own name for the tool (ACP's tool `name`), e.g. OpenCode's "bash", "edit". */
  name?: string
  kind?: string
  status?: 'pending' | 'in_progress' | 'completed' | 'failed'
  rawInput?: Record<string, unknown>
  rawOutput?: unknown
  content?: { type: string; content?: { type: string; text?: string; data?: string; mimeType?: string }; path?: string; oldText?: string | null; newText?: string }[]
  locations?: { path: string; line?: number }[]
  _meta?: Record<string, unknown>
  /** A command's output as it streamed (Codex sends it in `_meta.terminal_output_delta`, not as content). */
  output?: string
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const pick = (o: Record<string, unknown>, ...keys: string[]) => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]
  return undefined
}
const defined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))

/**
 * A diff cut to what changed, with a few unchanged lines around it: Antigravity sends the whole file before and after,
 * which would keep two copies of a big file in the transcript for a one-line edit.
 */
export function trimDiff(before: string, after: string, context = 3) {
  const a = before.split('\n'), b = after.split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const from = Math.max(0, start - context), cut = Math.max(0, end - context)
  return { old_string: a.slice(from, a.length - cut).join('\n'), new_string: b.slice(from, b.length - cut).join('\n') }
}

/**
 * The edits of an apply_patch text (Codex's patch format, which OpenCode's apply_patch takes too): per file, the lines
 * it takes out and puts in, with the unchanged lines between them. A file it adds is all new lines.
 */
export function patchEdits(patch: string): { file_path: string; old_string: string; new_string: string }[] {
  const out: { file_path: string; old_string: string; new_string: string }[] = []
  let cur: { file_path: string; old: string[]; new: string[] } | null = null
  const close = () => { if (cur) out.push({ file_path: cur.file_path, old_string: cur.old.join('\n'), new_string: cur.new.join('\n') }); cur = null }
  for (const line of patch.split('\n')) {
    const file = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line)
    if (file) { close(); cur = { file_path: file[1]!.trim(), old: [], new: [] }; continue }
    // A move writes a second file: it is one of the files the patch changes (and the guest gate must see it).
    const move = /^\*\*\* Move to: (.+)$/.exec(line)
    if (move) { out.push({ file_path: move[1]!.trim(), old_string: '', new_string: '' }); continue }
    if (!cur || line.startsWith('***')) continue
    if (line.startsWith('@@')) { if (cur.old.length || cur.new.length) { const f = cur.file_path; close(); cur = { file_path: f, old: [], new: [] } } continue }
    if (line.startsWith('-')) cur.old.push(line.slice(1))
    else if (line.startsWith('+')) cur.new.push(line.slice(1))
    else { cur.old.push(line.slice(1)); cur.new.push(line.slice(1)) }
  }
  close()
  return out
}

/**
 * A file change as Edit, Write or MultiEdit: from the agent's own old and new text, else from the diffs it sent (one
 * per hunk with Codex, maybe across files: each edit then names its file), else from its replacement chunks or patch.
 */
function fileEdit(t: ToolCall, i: Record<string, unknown>, path: string | undefined): { name: string; input: Record<string, unknown> } {
  const old = str(pick(i, 'oldString', 'old_string', 'old', 'TargetContent')), now = str(pick(i, 'newString', 'new_string', 'new', 'ReplacementContent'))
  // A diff without text (a rename, a file too big to diff) still names a file the call changes.
  const diffs = (t.content ?? []).filter((c) => c.type === 'diff' && c.path)
  const chunks = Array.isArray(i.ReplacementChunks) ? (i.ReplacementChunks as Record<string, unknown>[]) : []
  const patch = str(pick(i, 'patchText', 'patch'))
  const edits = old !== undefined || now !== undefined ? []
    : diffs.length ? [
      ...diffs.map((d) => ({ file_path: d.path!, ...(d.oldText == null ? { old_string: '', new_string: d.newText ?? '' } : trimDiff(d.oldText, d.newText ?? '')) })),
      // Files it names (its locations) that came without a diff at all.
      ...(t.locations ?? []).filter((l) => !diffs.some((d) => d.path === l.path)).map((l) => ({ file_path: l.path, old_string: '', new_string: '' })),
    ]
    : chunks.length ? chunks.map((c) => ({ file_path: path ?? '', old_string: str(c.TargetContent) ?? '', new_string: str(c.ReplacementContent) ?? '' }))
    : patch ? patchEdits(patch) : []
  if (diffs.length === 1 && diffs[0]!.oldText == null) return { name: 'Write', input: { file_path: diffs[0]!.path!, content: diffs[0]!.newText ?? '' } }
  if (edits.length === 1) return { name: 'Edit', input: edits[0]! }
  if (edits.length > 1) return { name: 'MultiEdit', input: { file_path: edits[0]!.file_path, edits } }
  return { name: 'Edit', input: defined({ file_path: path ?? '', old_string: old ?? '', new_string: now ?? '', replace_all: pick(i, 'replaceAll', 'replace_all') }) }
}

const BASH = ['bash', 'shell', 'run_shell_command', 'run_command', 'execute', 'exec', 'command', 'exec_command']

/**
 * A tool call as the Claude Code tool the web knows how to show (and the guest gate how to judge): Bash, Read, Edit,
 * Write, Grep, Glob, LS, WebFetch, WebSearch, TodoWrite, Task, MCP tools as mcp__<server>__<tool>. Agents name their
 * tools their own way (OpenCode: bash, read, edit; Gemini: run_shell_command, read_file; Antigravity: run_command with a
 * CommandLine, write_to_file with a TargetFile), so the agent's name and its ACP kind both count. What isn't recognised
 * keeps its own name and input, and shows as a generic step. `mcpServers`: the MCP servers DevDash gave the session,
 * whose tools agents name "<server>_<tool>" (or "mcp_<server>_<tool>", "<server>/<tool>").
 */
export function claudeTool(t: ToolCall, mcpServers: string[] = []): { name: string; input: Record<string, unknown> } {
  // Antigravity adds its own summary of each call (toolSummary): a shell command's description, noise anywhere else.
  const { toolSummary, ...i } = (t.rawInput ?? {}) as Record<string, unknown>
  // A call with no name of its own may carry it as its title (Antigravity's update_steps); a command's title is the command.
  const titled = !t.name && (!t.kind || t.kind === 'other' || t.kind === 'think') && /^[a-z][a-z0-9_]*$/.test(t.title ?? '')
  const raw = (t.name || (titled ? t.title! : '')).trim()
  const n = raw.toLowerCase()
  const diff = t.content?.find((c) => c.type === 'diff')
  const path = str(pick(i, 'filePath', 'file_path', 'absolute_path', 'path', 'file', 'TargetFile', 'AbsolutePath')) ?? diff?.path ?? t.locations?.[0]?.path
  const out = (t.rawOutput ?? {}) as Record<string, unknown>
  // Codex says which server and tool in its input ({server, tool, arguments}), under a title like "devdash: notify".
  if (t._meta?.is_mcp_tool_call === true && typeof i.server === 'string' && typeof i.tool === 'string') {
    const prefix = i.server === 'devdash' ? 'mcp__plugin_devdash_devdash__' : `mcp__${i.server}__`
    return { name: `${prefix}${i.tool}`, input: (i.arguments ?? {}) as Record<string, unknown> }
  }
  const bare = n.replace(/^mcp_+/, '')
  const server = mcpServers.find((s) => bare.startsWith(`${s.toLowerCase()}_`) || bare.startsWith(`${s.toLowerCase()}/`))
  if (server) {
    // DevDash's own tools carry the name Claude Code gives them as a plugin, so they look and are gated the same.
    const prefix = server === 'devdash' ? 'mcp__plugin_devdash_devdash__' : `mcp__${server}__`
    return { name: `${prefix}${raw.slice(raw.length - bare.length + server.length + 1)}`, input: i }
  }
  const command = str(pick(i, 'command', 'cmd', 'CommandLine'))
  // Codex runs a read, a search or a listing as a command, but says only which (its kind and title), not the command.
  if (n === 'exec_command' && command === undefined && (t.kind === 'read' || t.kind === 'search')) {
    const title = t.title ?? ''
    const quoted = /'(.*)'/.exec(title)?.[1]
    const search = /^Search(?: for '(.*)')?(?: in '?(.*?)'?)?$/.exec(title)
    if (t.kind === 'search') return { name: 'Grep', input: defined({ pattern: search?.[1] ?? title, path: search?.[2] || undefined }) }
    if (title.startsWith('List files')) return { name: 'LS', input: { path: quoted ?? '' } }
    return { name: 'Read', input: { file_path: path ?? quoted ?? title } }
  }
  // OpenCode's code mode ("execute" with JavaScript in `code`) is not a shell command.
  if ((BASH.includes(n) && !(n === 'execute' && command === undefined && typeof i.code === 'string')) || (!n && t.kind === 'execute')) {
    return { name: 'Bash', input: defined({ command: command ?? t.title ?? '', description: str(pick(i, 'description')) ?? str(toolSummary) }) }
  }
  if (['read', 'read_file', 'view', 'view_file', 'cat', 'view_image'].includes(n) || (!n && t.kind === 'read')) {
    return { name: 'Read', input: defined({ file_path: path ?? t.title ?? '', offset: pick(i, 'offset', 'line'), limit: pick(i, 'limit') }) }
  }
  if (['write', 'write_file', 'write_to_file', 'create'].includes(n)) {
    return { name: 'Write', input: { file_path: path ?? '', content: str(pick(i, 'content', 'CodeContent')) ?? diff?.newText ?? '' } }
  }
  if (['edit', 'replace', 'str_replace', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'apply_patch', 'patch'].includes(n) || (!n && t.kind === 'edit' && diff)) {
    return fileEdit(t, i, path)
  }
  // Codex's web searches: nameless, of kind search, with the action it took (searched, opened a page, looked in one).
  if (!n && t.kind === 'search' && ('action' in i || i.type === 'webSearch')) {
    const a = (i.action ?? {}) as { type?: string; query?: string | null; queries?: string[] | null; url?: string | null; pattern?: string | null }
    if (a.type === 'openPage' || a.type === 'findInPage') return { name: 'WebFetch', input: defined({ url: a.url ?? '', prompt: a.pattern ? `Find "${a.pattern}"` : undefined }) }
    return { name: 'WebSearch', input: { query: a.query || a.queries?.filter(Boolean).join(', ') || str(i.query) || '' } }
  }
  if (['grep', 'search_file_content', 'search', 'rg', 'grep_search'].includes(n) || (!n && t.kind === 'search' && pick(i, 'pattern'))) {
    return { name: 'Grep', input: defined({ pattern: str(pick(i, 'pattern', 'query', 'Query')) ?? t.title ?? '', path: str(pick(i, 'path', 'dir_path')), glob: str(pick(i, 'include', 'glob')) }) }
  }
  if (['glob', 'find', 'find_files', 'find_by_name'].includes(n)) return { name: 'Glob', input: defined({ pattern: str(pick(i, 'pattern')) ?? '', path: str(pick(i, 'path', 'dir_path')) }) }
  if (['list', 'ls', 'list_directory', 'list_dir'].includes(n)) return { name: 'LS', input: { path: path ?? str(pick(i, 'path', 'dir_path')) ?? '' } }
  if (['webfetch', 'web_fetch', 'fetch', 'read_url_content'].includes(n) || (!n && t.kind === 'fetch')) return { name: 'WebFetch', input: defined({ url: str(pick(i, 'url', 'Url')) ?? t.title ?? '', prompt: str(pick(i, 'prompt')) }) }
  if (['websearch', 'web_search', 'google_web_search', 'codesearch', 'search_web'].includes(n)) return { name: 'WebSearch', input: { query: str(pick(i, 'query')) ?? t.title ?? '' } }
  if (['todowrite', 'write_todos', 'todo_write'].includes(n) && Array.isArray(i.todos)) return { name: 'TodoWrite', input: { todos: todosOf(i.todos) } }
  // Antigravity's plan: its steps, done or not.
  if (n === 'update_steps' && Array.isArray(i.steps)) return { name: 'TodoWrite', input: { todos: todosOf(i.steps) } }
  if (n === 'question' && Array.isArray(i.questions)) return { name: 'AskUserQuestion', input: { questions: i.questions } }
  if (['task', 'agent', 'subagent'].includes(n)) {
    return { name: 'Task', input: defined({ description: str(pick(i, 'description')) ?? t.title ?? '', prompt: str(pick(i, 'prompt')), subagent_type: str(pick(i, 'subagent_type', 'subagentType', 'agent')) }) }
  }
  // Antigravity's subagents, its timed check-backs and its background commands.
  if (n === 'invoke_subagent') return { name: 'Task', input: defined({ description: str(i.Role) ?? t.title ?? '', prompt: str(i.Prompt), subagent_type: str(i.TypeName) }) }
  if (n === 'schedule' && i.DurationSeconds !== undefined) return { name: 'ScheduleWakeup', input: defined({ delaySeconds: i.DurationSeconds, reason: str(i.Prompt) }) }
  if (n === 'manage_task' && i.Action === 'status') return { name: 'BashOutput', input: { task_id: i.TaskId } }
  if (n === 'skill') return { name: 'Skill', input: { skill: str(pick(i, 'name', 'skill', 'id')) ?? '' } }
  // Codex's image generation: the picture it made and where it saved it.
  if (!n && t.title === 'Image generation') return { name: 'generate_image', input: defined({ file_path: str(out.savedPath), prompt: str(out.revisedPrompt) }) }
  // Not recognised: its own name and input. A name that is only the title gets no copy of it as its input.
  return { name: raw || t.title || 'Tool', input: Object.keys(i).length ? i : raw ? defined({ description: t.title }) : {} }
}

/** To-do lists in Claude Code's TodoWrite shape: content, status, and the text shown while it's in progress. */
export function todosOf(list: unknown[]): { content: string; status: 'pending' | 'in_progress' | 'completed'; activeForm: string }[] {
  return list.flatMap((e) => {
    const o = (e ?? {}) as Record<string, unknown>
    const content = str(o.content) ?? str(o.description) ?? str(o.text) ?? str(o.title)
    if (!content) return []
    const s = str(o.status)
    const status = s === 'completed' || s === 'done' ? 'completed' : s === 'in_progress' ? 'in_progress' : 'pending'
    return [{ content, status, activeForm: content }]
  })
}

type Block = { type?: string; text?: string; data?: string; mimeType?: string }
/** Codex's MCP results: the server's own answer ({content: […]}) and its error, in the raw output. */
const mcpContent = (t: ToolCall) => {
  const c = ((t.rawOutput ?? {}) as { result?: { content?: unknown } }).result?.content
  return Array.isArray(c) ? (c as Block[]) : null
}

/** What a finished tool call returned, as text: its text content, else its raw output. Long output is cut. */
export function toolOutput(t: ToolCall, max = 60_000): string {
  const text = (t.content ?? []).flatMap((c) => (c.type === 'content' && c.content?.type === 'text' && c.content.text ? [c.content.text] : [])).join('\n')
  const diffs = (t.content ?? []).filter((c) => c.type === 'diff').map((c) => `Edited ${c.path}`)
  let out = text || diffs.join('\n') || (t.output ?? '')
  if (!out && t.rawOutput !== undefined) {
    const r = t.rawOutput as Record<string, unknown> | string
    const mcp = mcpContent(t)
    const error = typeof r === 'object' ? (r.error as { message?: unknown } | string | null | undefined) : undefined
    out = typeof r === 'string' ? r
      : str(r?.output) ?? (mcp ? mcp.flatMap((b) => (b.type === 'text' && b.text ? [b.text] : [])).join('\n') : undefined)
        ?? str(error) ?? str((error as { message?: unknown } | null)?.message)
        // Only how it ended (Codex's exit code for a read): no output, not a JSON dump.
        ?? (r && Object.keys(r).every((k) => ['exit_code', 'metadata', 'error'].includes(k)) ? '' : JSON.stringify(r))
  }
  return cut(out, max)
}
const cut = (out: string, max = 60_000) => (out.length > max ? `${out.slice(0, max)}\n… (cut: ${out.length.toLocaleString('en')} characters in all)` : out)

/** Bigger pictures aren't kept in the transcript (it would be megabytes a step): the file it saved them to is. */
const IMAGE_MAX = 2_500_000
/** The pictures a tool call returned (a read image, a generated one, a video's frames), as Claude Code's image blocks. */
export function toolImages(t: ToolCall): Record<string, unknown>[] {
  const blocks: Block[] = [...(t.content ?? []).flatMap((c) => (c.type === 'content' && c.content ? [c.content] : [])), ...(mcpContent(t) ?? [])]
  return blocks.filter((b) => b.type === 'image' && typeof b.data === 'string' && b.data.length <= IMAGE_MAX)
    .map((b) => ({ type: 'image', source: { type: 'base64', media_type: b.mimeType ?? 'image/png', data: b.data } }))
}

/**
 * A result as Claude Code words it for that tool. Antigravity's shell output starts "Command exited with code N." (a
 * failing command still "completed"): Claude Code's says "Exit code N" only when it failed, and fails the step.
 * Antigravity's and OpenCode's reads number their lines "12: text", Claude Code's "12→text".
 */
export function tidyOutput(name: string, text: string): { text: string; error: boolean } {
  let error = false
  if (name === 'Bash') {
    // Only its own opening (after its note that it cut a long output), never the same words in the output itself.
    text = text.replace(/\r\n/g, '\n').replace(/^((?:The tool's output was truncated[^\n]*\n\nHere is a preview[^\n]*\n)?)(?:Duration: [^\n]*\n)?Command exited with code (\d+)\.\n\n(?:Command output:\n|No output from the command\.\n?)?/, (_, note: string, code: string) => {
      error = code !== '0'
      return `${note}${error ? `Exit code ${code}\n` : ''}`
    })
  }
  if (name === 'Read') {
    const lines = text.split('\n')
    const at = lines.findIndex((l) => /^\d+:( |$)/.test(l))
    const header = at === 0 || (at === 1 && /^(Showing lines|Partial read|Read file)/.test(lines[0]!))
    if (header && lines.slice(at).every((l) => !l || /^\d+:( |$)/.test(l))) text = lines.map((l, k) => (k >= at ? l.replace(/^(\d+):( |$)/, '$1\t') : l)).join('\n')
  }
  return { text, error }
}

/** An input that only says where it runs (OpenCode's first notice of a shell call, agy's Cwd) isn't the call yet. */
const inputKnown = (t: ToolCall) => !!t.rawInput && Object.keys(t.rawInput).some((k) => !['cwd', 'workdir', 'directory', 'Cwd'].includes(k))

export type Usage = { totalTokens?: number; inputTokens?: number; outputTokens?: number; cachedReadTokens?: number; cachedWriteTokens?: number; thoughtTokens?: number }

/**
 * Everything a turn wrote, reasoning included: its total less what it read. Agents differ on whether output counts the
 * reasoning (Codex's does, OpenCode's doesn't), and the total settles it; without one, output and reasoning are added.
 */
export function written(u: Usage): number {
  const read = (u.inputTokens ?? 0) + (u.cachedReadTokens ?? 0) + (u.cachedWriteTokens ?? 0)
  return typeof u.totalTokens === 'number' && u.totalTokens >= read ? u.totalTokens - read : (u.outputTokens ?? 0) + (u.thoughtTokens ?? 0)
}

/** A tool call as it stands, and how far it got: held back, written out (as `mapped`), answered. */
type Tool = ToolCall & { used?: boolean; done?: boolean; held?: boolean; mapped?: string }

type Options = { model: () => string | null; mcpServers: string[]; sessionId: string; parent?: string; explain?: (text: string) => string | null }

/**
 * Builds Claude-shaped transcript messages from one session's ACP updates. Text and thinking stream as stream_event
 * deltas (live only) and are written out as one assistant message when the agent moves on (a tool call, a new message,
 * the end of the turn). A tool call becomes an assistant tool_use once its input is known, and a user tool_result when
 * it finishes. A plan becomes a TodoWrite step. `emit(msg, live)`: live-only messages aren't kept in the transcript.
 */
export class Transcriber {
  private text = ''
  private thought = ''
  private messageId: string | undefined
  private tools = new Map<string, Tool>()
  private plans = 0
  private claimed = new Set<string>()
  /** The turn's last words, for the result. */
  lastText = ''
  /** Tool calls this turn: the result's step count. */
  steps = 0
  /** The turn's reply was only the agent's own error line, now said plainly (o.explain): the turn failed. */
  failed: string | null = null

  private emit: (msg: Record<string, unknown>, live?: boolean) => void
  /**
   * `parent`: a subagent's transcriber, whose messages nest under the parent's Task step with that tool id. `explain`:
   * a reply that is only the agent's error line, in plain words (else null).
   */
  private o: Options

  constructor(emit: (msg: Record<string, unknown>, live?: boolean) => void, o: Options) {
    this.emit = emit
    this.o = o
  }

  update(u: Record<string, unknown>) {
    const kind = u.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const c = u.content as { type?: string; text?: string } | undefined
      if (c?.type !== 'text' || !c.text) return
      const id = str(u.messageId)
      if (id && this.messageId && id !== this.messageId) this.flush()
      if (id) this.messageId = id
      if (kind === 'agent_thought_chunk') {
        if (this.text) this.flush() // thinking after text starts the next message
        this.thought += c.text
        return
      }
      this.text += c.text
      if (!this.o.parent) this.emit({ type: 'stream_event', parent_tool_use_id: null, session_id: this.o.sessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: c.text } } }, true)
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      this.tool(u as unknown as ToolCall)
    } else if (kind === 'plan' && Array.isArray(u.entries)) {
      this.flush()
      const id = `plan-${this.o.sessionId.slice(0, 8)}-${++this.plans}-${randomUUID().slice(0, 8)}`
      this.assistant(`tool-${id}`, [{ type: 'tool_use', id, name: 'TodoWrite', input: { todos: todosOf(u.entries) } }])
      this.result(id, 'The to-do list is updated.', false)
    }
  }

  /**
   * A user message replayed by session/load (a turn typed in the agent's own terminal app). A prompt comes back as one
   * chunk per block (codex-acp: under one messageId; DevDash's notes are blocks of their own), so the chunks that follow
   * one another are one message: counted as several prompts, the replay would look longer than DevDash's transcript.
   */
  userText(text: string, id?: string) {
    this.flush()
    if (this.user && this.user.id === id) return void this.user.content.push({ type: 'text', text })
    const content: Record<string, unknown>[] = [{ type: 'text', text }]
    this.emit({ type: 'user', uuid: id ?? randomUUID(), parent_tool_use_id: null, session_id: this.o.sessionId, message: { role: 'user', content } })
    this.user = { id, content }
  }
  /** The replayed user message the next chunk may belong to (userText); anything else said in between ends it. */
  private user: { id?: string; content: Record<string, unknown>[] } | null = null

  private tool(t: ToolCall) {
    const was = this.tools.get(t.toolCallId)
    const now = { ...was, ...defined(t as unknown as Record<string, unknown>) } as Tool
    const delta = (t._meta?.terminal_output_delta as { data?: unknown } | undefined)?.data
    if (typeof delta === 'string' && (was?.output?.length ?? 0) < 200_000) now.output = (was?.output ?? '') + delta
    this.tools.set(t.toolCallId, now)
    if (!was) this.flush()
    const known = inputKnown(now)
    const finished = now.status === 'completed' || now.status === 'failed'
    if (!now.used && (known || finished || now.status === 'in_progress')) this.use(now, finished)
    if (finished && !now.done) {
      now.done = true
      const { text, error } = tidyOutput(now.mapped ?? '', toolOutput(now, Infinity))
      this.result(now.toolCallId, cut(text), now.status === 'failed' || error, toolImages(now))
    }
  }

  /**
   * Writes the step out once what it shows is known: an edit's change, a write's text, a search's words. Agents say
   * those late (Antigravity's diff and Codex's search query come as it finishes), and a step is written only once.
   * `force`: it finished (or the turn ended), so whatever it has is all there is.
   */
  private use(t: Tool, force: boolean) {
    const { name, input } = claudeTool(t, this.o.mcpServers)
    const ready = name === 'Edit' ? !!(input.old_string || input.new_string) : name === 'Write' ? !!input.content
      : name === 'WebSearch' ? !!input.query : name === 'WebFetch' ? !!input.url : name !== 'generate_image'
    if (!ready && !force) return void (t.held = true)
    if (t.held) this.flush() // what it said while the step was held comes first, as it did
    t.used = true
    t.mapped = name
    this.steps++
    this.assistant(`tool-${t.toolCallId}`, [{ type: 'tool_use', id: t.toolCallId, name, input }])
  }

  /** The newest Task step that no subagent has claimed yet: where a new child session's activity goes. */
  claimTask(): string | null {
    const open = [...this.tools.values()].filter((t) => t.used && !t.done && !this.claimed.has(t.toolCallId) && claudeTool(t, this.o.mcpServers).name === 'Task')
    const id = open.at(-1)?.toolCallId ?? null
    if (id) this.claimed.add(id)
    return id
  }

  /**
   * The tool call a permission request is about, as the Claude Code tool the person is asked to allow. `known`: the
   * agent said what the call does (its input), not only a title. `kind`: ACP's (read, edit, delete, move, execute…).
   */
  describe(t: ToolCall) {
    const was = this.tools.get(t.toolCallId)
    const now = { ...was, ...defined(t as unknown as Record<string, unknown>) } as ToolCall
    return { ...claudeTool(now, this.o.mcpServers), known: inputKnown(now), kind: now.kind }
  }

  /** It has something to say for this turn: words, thinking or a step. */
  get said() { return !!(this.text.trim() || this.thought.trim() || this.lastText || this.steps) }

  /** Writes out the text and thinking so far as one assistant message. */
  flush() {
    const content: Record<string, unknown>[] = []
    const plain = this.text.trim() ? this.o.explain?.(this.text) : null
    if (plain) this.text = this.failed = plain
    if (this.thought.trim()) content.push({ type: 'thinking', thinking: this.thought })
    if (this.text.trim()) content.push({ type: 'text', text: this.text })
    if (this.text.trim()) this.lastText = this.text.trim()
    this.text = this.thought = ''
    if (!content.length) return
    this.assistant(`${this.messageId ?? 'msg'}-${randomUUID().slice(0, 8)}`, content)
    this.messageId = undefined
  }

  /** The end of a turn: anything still unsaid, unfinished tool steps closed, and the result Claude Code would send. */
  end(o: { stopReason: string; durationMs: number; costUsd: number | null; usage?: Usage | null; error?: string; fresh: boolean }) {
    this.flush()
    this.user = null
    // An error the agent answered with is said in the conversation too, as Claude Code says its own.
    if (o.error) this.assistant(`error-${randomUUID().slice(0, 8)}`, [{ type: 'text', text: o.error }])
    const error = o.error ?? this.failed ?? undefined
    for (const t of this.tools.values()) {
      if (t.held && !t.used) this.use(t, true)
      if (t.used && !t.done) {
        t.done = true
        this.result(t.toolCallId, o.stopReason === 'cancelled' ? 'Stopped.' : error ?? 'No result.', true)
      }
    }
    this.tools.clear()
    const ok = !error && o.stopReason !== 'refusal' && o.stopReason !== 'cancelled'
    const u = o.usage ?? {}
    this.emit({
      type: 'result', uuid: randomUUID(), session_id: this.o.sessionId,
      subtype: ok ? 'success' : 'error_during_execution', is_error: !ok && o.stopReason !== 'cancelled',
      result: error ?? (o.stopReason === 'refusal' ? 'The model refused to answer.' : this.lastText),
      ...(o.stopReason === 'cancelled' ? { terminal_reason: 'aborted_by_user' } : {}),
      duration_ms: o.durationMs, num_turns: this.steps,
      ...(o.costUsd !== null ? { total_cost_usd: o.costUsd } : {}),
      usage: {
        input_tokens: u.inputTokens ?? 0, output_tokens: written(u),
        cache_read_input_tokens: u.cachedReadTokens ?? 0, cache_creation_input_tokens: u.cachedWriteTokens ?? 0,
      },
      devdash_fresh: o.fresh,
    })
    this.lastText = ''
    this.steps = 0
    this.failed = null
  }

  private assistant(uuid: string, content: Record<string, unknown>[]) {
    this.user = null
    this.emit({ type: 'assistant', uuid, parent_tool_use_id: this.o.parent ?? null, session_id: this.o.sessionId, message: { id: uuid, role: 'assistant', model: this.o.model() ?? undefined, content } })
  }

  private result(id: string, text: string, isError: boolean, images: Record<string, unknown>[] = []) {
    this.user = null
    const content = images.length ? [{ type: 'text', text }, ...images] : text
    this.emit({ type: 'user', uuid: `result-${id}`, parent_tool_use_id: this.o.parent ?? null, session_id: this.o.sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } })
  }
}
