import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { claudeTool, patchEdits, Rpc, tidyOutput, todosOf, toolImages, toolOutput, Transcriber, trimDiff, written } from './acp.ts'

test("agents' tools show as the Claude Code tools the web and the guest gate know", () => {
  assert.deepEqual(claudeTool({ toolCallId: 'a', name: 'bash', kind: 'execute', rawInput: { command: 'ls -la', description: 'List' } }), { name: 'Bash', input: { command: 'ls -la', description: 'List' } })
  assert.deepEqual(claudeTool({ toolCallId: 'a', name: 'read', rawInput: { filePath: '/srv/x.ts', offset: 10, limit: 5 } }), { name: 'Read', input: { file_path: '/srv/x.ts', offset: 10, limit: 5 } })
  assert.deepEqual(claudeTool({ toolCallId: 'a', name: 'edit', rawInput: { filePath: '/srv/x.ts', oldString: 'a', newString: 'b' } }),
    { name: 'Edit', input: { file_path: '/srv/x.ts', old_string: 'a', new_string: 'b' } })
  // An edit known only from its diff (another agent's naming), and Gemini's tool names.
  assert.deepEqual(claudeTool({ toolCallId: 'a', kind: 'edit', content: [{ type: 'diff', path: '/srv/y.ts', oldText: 'x', newText: 'y' }] }),
    { name: 'Edit', input: { file_path: '/srv/y.ts', old_string: 'x', new_string: 'y' } })
  assert.equal(claudeTool({ toolCallId: 'a', name: 'run_shell_command', rawInput: { command: 'npm test' } }).name, 'Bash')
  assert.deepEqual(claudeTool({ toolCallId: 'a', name: 'grep', rawInput: { pattern: 'TODO', path: '/srv', include: '*.ts' } }), { name: 'Grep', input: { pattern: 'TODO', path: '/srv', glob: '*.ts' } })
  assert.deepEqual(claudeTool({ toolCallId: 'a', name: 'todowrite', rawInput: { todos: [{ content: 'Ship', status: 'in_progress', priority: 'high' }] } }),
    { name: 'TodoWrite', input: { todos: [{ content: 'Ship', status: 'in_progress', activeForm: 'Ship' }] } })
  // MCP tools: DevDash's own are named as Claude Code names its plugin's, so the net_ tools stay tailnet-gated.
  assert.equal(claudeTool({ toolCallId: 'a', name: 'devdash_net_devices' }, ['devdash', 'ida']).name, 'mcp__plugin_devdash_devdash__net_devices')
  assert.equal(claudeTool({ toolCallId: 'a', name: 'ida_decompile', rawInput: { addr: 1 } }, ['devdash', 'ida']).name, 'mcp__ida__decompile')
  // Unknown: its own name and input.
  assert.deepEqual(claudeTool({ toolCallId: 'a', name: 'lsp_hover', rawInput: { file: 'x' } }), { name: 'lsp_hover', input: { file: 'x' } })
  assert.deepEqual(todosOf([{ description: 'A', status: 'done' }, { nope: 1 }]), [{ content: 'A', status: 'completed', activeForm: 'A' }])
  // Antigravity's (Cascade-style) names and inputs, and MCP tools named mcp_<server>_<tool> or <server>/<tool>.
  assert.deepEqual(claudeTool({ toolCallId: 'a', kind: 'execute', title: 'Running command', rawInput: { CommandLine: 'npm test', Cwd: '/srv' } }), { name: 'Bash', input: { command: 'npm test' } })
  assert.deepEqual(claudeTool({ toolCallId: 'a', name: 'write_to_file', rawInput: { TargetFile: '/srv/a.json', CodeContent: '{}' } }), { name: 'Write', input: { file_path: '/srv/a.json', content: '{}' } })
  assert.equal(claudeTool({ toolCallId: 'a', name: 'read_url_content', rawInput: { Url: 'https://x.dev' } }).input.url, 'https://x.dev')
  assert.equal(claudeTool({ toolCallId: 'a', name: 'mcp_devdash_notify' }, ['devdash']).name, 'mcp__plugin_devdash_devdash__notify')
  assert.equal(claudeTool({ toolCallId: 'a', name: 'devdash/task_get' }, ['devdash']).name, 'mcp__plugin_devdash_devdash__task_get')
})

test('a permission request says whether the agent gave the call itself, or only a title', () => {
  const t = new Transcriber(() => {}, { model: () => null, mcpServers: [], sessionId: 's' })
  assert.equal(t.describe({ toolCallId: 'a', kind: 'execute', title: 'Running command' }).known, false)
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'b', kind: 'execute', rawInput: { CommandLine: 'ls' } })
  assert.deepEqual(t.describe({ toolCallId: 'b', status: 'pending' }), { name: 'Bash', input: { command: 'ls' }, known: true, kind: 'execute' })
})

test('tool output: text content, else what was edited, else the raw output; huge output is cut', () => {
  assert.equal(toolOutput({ toolCallId: 'a', content: [{ type: 'content', content: { type: 'text', text: 'hi' } }] }), 'hi')
  assert.equal(toolOutput({ toolCallId: 'a', content: [{ type: 'diff', path: '/x', newText: 'y' }] }), 'Edited /x')
  assert.equal(toolOutput({ toolCallId: 'a', rawOutput: { output: 'done', metadata: {} } }), 'done')
  assert.match(toolOutput({ toolCallId: 'a', rawOutput: 'x'.repeat(70_000) }), /cut: 70,000 characters/)
})

test("Codex's shapes: an MCP call names its server and tool in its input, a command's output streams in _meta", () => {
  const mcp = { toolCallId: 'm', kind: 'execute', title: 'devdash: notify', rawInput: { server: 'devdash', tool: 'notify', arguments: { message: 'hi' } }, _meta: { is_mcp_tool_call: true } }
  assert.deepEqual(claudeTool(mcp, ['devdash']), { name: 'mcp__plugin_devdash_devdash__notify', input: { message: 'hi' } })
  assert.deepEqual(claudeTool({ ...mcp, rawInput: { server: 'gh', tool: 'search', arguments: {} } }), { name: 'mcp__gh__search', input: {} })
  // Without Codex's marker it's an ordinary command.
  assert.equal(claudeTool({ ...mcp, _meta: {} }).name, 'Bash')
  assert.deepEqual(claudeTool({ toolCallId: 'c', kind: 'execute', rawInput: { command: 'npm test', cwd: '/x' } }), { name: 'Bash', input: { command: 'npm test' } })

  const out: Record<string, unknown>[] = []
  const t = new Transcriber((msg) => out.push(msg), { model: () => null, mcpServers: ['devdash'], sessionId: 's' })
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'c', kind: 'execute', title: 'npm test', status: 'in_progress', rawInput: { command: 'npm test', cwd: '/x' } })
  t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c', _meta: { terminal_output_delta: { data: 'ok 1\n', terminal_id: 'c' } } })
  t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c', name: 'exec_command', status: 'completed', rawOutput: { exit_code: 0 }, _meta: { terminal_output_delta: { data: 'ok 2\n', terminal_id: 'c' } } })
  const result = out.find((m) => (m.message as { content: { type: string }[] }).content[0]!.type === 'tool_result')!
  assert.equal((result.message as { content: { content: string }[] }).content[0]!.content, 'ok 1\nok 2\n')
})

/** Runs updates through a Transcriber; the kept messages' content blocks, flattened (tool_use, tool_result…). */
function run(updates: Record<string, unknown>[], mcpServers: string[] = ['devdash']) {
  const kept: Record<string, unknown>[] = []
  const t = new Transcriber((msg, live) => { if (!live) kept.push(msg) }, { model: () => null, mcpServers, sessionId: 's' })
  for (const u of updates) t.update(u)
  t.end({ stopReason: 'end_turn', durationMs: 1, costUsd: null, fresh: false })
  const blocks = kept.flatMap((m) => ((m.message as { content?: Record<string, unknown>[] } | undefined)?.content ?? []))
  return { uses: blocks.filter((b) => b.type === 'tool_use'), results: blocks.filter((b) => b.type === 'tool_result') }
}
const text = (t: string) => ({ type: 'content', content: { type: 'text', text: t } })

// Shapes from codex-acp 2.14 (its CommandReporter, FileChangeReporter, WebSearchReporter, ImageViewReporter,
// ImageGenerationReporter, McpToolReporter), trimmed from the owner's Codex sessions.
test("Codex's reads, searches and listings run as commands, but show as the read, search or listing they are", () => {
  const read = { toolCallId: 'r', name: 'exec_command', kind: 'read', title: "Read file '/srv/icetv/.claude/brief.md'", locations: [{ path: '/srv/icetv/.claude/brief.md' }] }
  assert.deepEqual(claudeTool(read), { name: 'Read', input: { file_path: '/srv/icetv/.claude/brief.md' } })
  assert.deepEqual(claudeTool({ toolCallId: 's', name: 'exec_command', kind: 'search', title: "Search for 'whoosh' in public/sfx" }), { name: 'Grep', input: { pattern: 'whoosh', path: 'public/sfx' } })
  assert.deepEqual(claudeTool({ toolCallId: 'l', name: 'exec_command', kind: 'read', title: "List files in 'public/sfx'" }), { name: 'LS', input: { path: 'public/sfx' } })
  // Where it says the command (asking leave to run it), it is the command: the guest gate judges what really runs.
  assert.equal(claudeTool({ ...read, rawInput: { command: 'cat .claude/brief.md' } }).name, 'Bash')
  // The read's output, and no "{"exit_code":0}" where it had none.
  const r = run([{ sessionUpdate: 'tool_call', ...read, status: 'in_progress' }, { sessionUpdate: 'tool_call_update', toolCallId: 'r', status: 'completed', rawOutput: { exit_code: 0 } }])
  assert.equal(r.results[0]!.content, '')
})

test("Codex's patch: every hunk of every file it changed, a new file as written", () => {
  const diffs = [
    { type: 'diff', path: '/w/apply_cues.py', oldText: 'GROUNDS = ["grey", "green"]', newText: 'GROUNDS = ["grey", "green", "gold"]', _meta: { kind: 'update' } },
    { type: 'diff', path: '/w/apply_cues.py', oldText: '        print(c["id"])', newText: '        print(c["id"], c.get("ground"))', _meta: { kind: 'update' } },
    { type: 'diff', path: '/w/keep.md', oldText: null, newText: '# Kept sounds\n', _meta: { kind: 'add' } },
  ]
  const patch = { toolCallId: 'p', kind: 'edit', title: 'Editing files', status: 'in_progress' as const, content: diffs }
  assert.deepEqual(claudeTool(patch), { name: 'MultiEdit', input: { file_path: '/w/apply_cues.py', edits: [
    { file_path: '/w/apply_cues.py', old_string: 'GROUNDS = ["grey", "green"]', new_string: 'GROUNDS = ["grey", "green", "gold"]' },
    { file_path: '/w/apply_cues.py', old_string: '        print(c["id"])', new_string: '        print(c["id"], c.get("ground"))' },
    { file_path: '/w/keep.md', old_string: '', new_string: '# Kept sounds\n' },
  ] } })
  assert.deepEqual(claudeTool({ ...patch, content: [diffs[2]!] }), { name: 'Write', input: { file_path: '/w/keep.md', content: '# Kept sounds\n' } })
  assert.equal(claudeTool({ ...patch, content: [diffs[0]!] }).name, 'Edit')
})

test("Codex's web search says its query, which it knows only as it finishes; an opened page is a fetch", () => {
  const start = { sessionUpdate: 'tool_call', toolCallId: 'w', kind: 'search', title: 'Web search', status: 'in_progress', rawInput: { type: 'webSearch', id: 'w', query: '', action: null } }
  const done = (action: Record<string, unknown>) => ({ sessionUpdate: 'tool_call_update', toolCallId: 'w', status: 'completed', rawInput: { type: 'webSearch', id: 'w', query: 'q', action } })
  assert.deepEqual(run([start, done({ type: 'search', query: null, queries: ['site:sec.gov nvda', 'site:nvidia.com board'] })]).uses, [{ type: 'tool_use', id: 'w', name: 'WebSearch', input: { query: 'site:sec.gov nvda, site:nvidia.com board' } }])
  assert.deepEqual(run([start, done({ type: 'openPage', url: 'https://nvidianews.nvidia.com/bios/jensen-huang' })]).uses[0]!.input, { url: 'https://nvidianews.nvidia.com/bios/jensen-huang' })
  // Not written out before then: a step is written once, and an empty query would stay.
  assert.deepEqual(run([start]).uses[0]!.input, { query: '' }, 'unless the turn ends first')
})

test("Codex's images and MCP results: the picture it viewed or made, the server's answer not its JSON", () => {
  assert.deepEqual(claudeTool({ toolCallId: 'v', name: 'view_image', kind: 'read', title: 'View Image /w/check.jpg', rawInput: { path: '/w/check.jpg' }, locations: [{ path: '/w/check.jpg' }] }),
    { name: 'Read', input: { file_path: '/w/check.jpg' } })
  const gen = run([
    { sessionUpdate: 'tool_call', toolCallId: 'g', kind: 'other', title: 'Image generation', status: 'in_progress', rawInput: { id: 'g' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'g', status: 'completed', content: [text('Revised prompt: a turquoise wave'), { type: 'content', content: { type: 'image', data: 'iVBORw0K', mimeType: 'image/png' } }],
      rawOutput: { status: 'completed', revisedPrompt: 'a turquoise wave', result: 'iVBORw0K', savedPath: '/home/m/.codex/generated_images/ig_1.png' } },
  ])
  assert.deepEqual(gen.uses[0]!.input, { file_path: '/home/m/.codex/generated_images/ig_1.png', prompt: 'a turquoise wave' })
  assert.deepEqual(gen.results[0]!.content, [{ type: 'text', text: 'Revised prompt: a turquoise wave' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0K' } }])
  assert.deepEqual(toolImages({ toolCallId: 'x', content: [{ type: 'content', content: { type: 'image', data: 'A'.repeat(3_000_000) } }] }), [], 'too big to keep')

  const mcp = { toolCallId: 'm', rawOutput: { result: { content: [{ type: 'text', text: 'This window contains a gap in the audio timeline.' }], structuredContent: { error_code: 'INVALID_ARGUMENT' } }, error: null } }
  assert.equal(toolOutput(mcp), 'This window contains a gap in the audio timeline.')
  assert.equal(toolOutput({ toolCallId: 'm', rawOutput: { result: null, error: { message: 'tool not found' } } }), 'tool not found')
  // Compaction: a step named by its title, without the title again as its input.
  assert.deepEqual(claudeTool({ toolCallId: 'k', title: 'Compact conversation', kind: 'think' }), { name: 'Compact conversation', input: {} })
})

// Antigravity's raw ACP isn't on disk: these follow what DevDash's saved transcripts of it show (an edit's input known
// before its diff, whole files as the diff, "N: text" reads, "Command exited with code N." output) and agy's names.
test("Antigravity's edits show their change, though the diff (of the whole file) comes only as they finish", () => {
  const before = Array.from({ length: 40 }, (_, k) => `line ${k}`)
  const after = before.map((l) => (l === 'line 20' ? 'line twenty' : l))
  const r = run([
    { sessionUpdate: 'tool_call', toolCallId: 'e', name: 'replace_file_content', kind: 'edit', title: 'Edit file', status: 'in_progress', rawInput: { TargetFile: '/w/a.py', toolSummary: 'Fix it' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'e', status: 'completed', content: [{ type: 'diff', path: '/w/a.py', oldText: before.join('\n'), newText: after.join('\n') }] },
    { sessionUpdate: 'tool_call', toolCallId: 'w', name: 'write_to_file', kind: 'edit', title: 'Write file', status: 'in_progress', rawInput: { TargetFile: '/w/notes.md' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'w', status: 'completed', content: [{ type: 'diff', path: '/w/notes.md', oldText: '', newText: '# Notes\n' }] },
  ])
  assert.deepEqual(r.uses.map((u) => [u.name, u.input]), [
    ['Edit', { file_path: '/w/a.py', old_string: 'line 17\nline 18\nline 19\nline 20\nline 21\nline 22\nline 23', new_string: 'line 17\nline 18\nline 19\nline twenty\nline 21\nline 22\nline 23' }],
    ['Write', { file_path: '/w/notes.md', content: '# Notes\n' }],
  ])
  // Its chunks, where it says them in its input.
  assert.deepEqual(claudeTool({ toolCallId: 'c', name: 'multi_replace_file_content', rawInput: { TargetFile: '/w/a.py', ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: 'b' }, { TargetContent: 'c', ReplacementContent: 'd' }] } }).input,
    { file_path: '/w/a.py', edits: [{ file_path: '/w/a.py', old_string: 'a', new_string: 'b' }, { file_path: '/w/a.py', old_string: 'c', new_string: 'd' }] })
})

test("Antigravity's commands, reads, plan and its own tools read as Claude Code's", () => {
  const bash = run([
    { sessionUpdate: 'tool_call', toolCallId: 'b', kind: 'execute', title: 'Running command', status: 'pending', rawInput: { Cwd: '/w' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'in_progress', rawInput: { CommandLine: 'python3 apply_cues.py', Cwd: '/w', toolSummary: 'Run the cue script' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed', content: [text("Command exited with code 1.\n\nCommand output:\nTraceback (most recent call last):\r\nKeyError: 'id'\r\n")] },
  ])
  assert.deepEqual(bash.uses[0]!.input, { command: 'python3 apply_cues.py', description: 'Run the cue script' })
  assert.deepEqual([bash.results[0]!.content, bash.results[0]!.is_error], ["Exit code 1\nTraceback (most recent call last):\nKeyError: 'id'\n", true], 'a failing command fails its step')
  assert.deepEqual(tidyOutput('Bash', 'Duration: 24s\nCommand exited with code 0.\n\nCommand output:\nok\r\n'), { text: 'ok\n', error: false })
  assert.deepEqual(tidyOutput('Read', 'Showing lines 1-2 of 871\n1: <!DOCTYPE html>\n2: <html lang="ar">'), { text: 'Showing lines 1-2 of 871\n1\t<!DOCTYPE html>\n2\t<html lang="ar">', error: false })
  assert.equal(tidyOutput('Read', 'key: value\n1: not numbered').text, 'key: value\n1: not numbered', 'a file of its own, not numbered lines')
  assert.equal(tidyOutput('Grep', '1: x').text, '1: x')

  const steps = { toolCallId: 'p', title: 'update_steps', kind: 'other', rawInput: { steps: [{ status: 'done', title: 'Read the brief' }, { status: 'in_progress', title: 'Fix the grounds' }] } }
  assert.deepEqual(claudeTool(steps), { name: 'TodoWrite', input: { todos: [{ content: 'Read the brief', status: 'completed', activeForm: 'Read the brief' }, { content: 'Fix the grounds', status: 'in_progress', activeForm: 'Fix the grounds' }] } })
  assert.deepEqual(claudeTool({ toolCallId: 'a', title: 'invoke_subagent', kind: 'other', rawInput: { Prompt: 'List every skill.', Role: 'Skill Discovery Verifier', TypeName: 'research' } }),
    { name: 'Task', input: { description: 'Skill Discovery Verifier', prompt: 'List every skill.', subagent_type: 'research' } })
  assert.deepEqual(claudeTool({ toolCallId: 'a', title: 'schedule', kind: 'other', rawInput: { DurationSeconds: 45, Prompt: 'Retry the render.' } }), { name: 'ScheduleWakeup', input: { delaySeconds: 45, reason: 'Retry the render.' } })
  assert.deepEqual(claudeTool({ toolCallId: 'a', title: 'manage_task', kind: 'other', rawInput: { Action: 'status', TaskId: '91d4/task-45' } }), { name: 'BashOutput', input: { task_id: '91d4/task-45' } })
  assert.deepEqual(claudeTool({ toolCallId: 'a', name: 'mcp_devdash_notify', rawInput: { message: 'Ready.', toolSummary: 'Notify user' } }, ['devdash']), { name: 'mcp__plugin_devdash_devdash__notify', input: { message: 'Ready.' } })
  // A command's title is its command, never a tool name.
  assert.deepEqual(claudeTool({ toolCallId: 'a', kind: 'execute', title: 'ls' }), { name: 'Bash', input: { command: 'ls' } })
})

// Shapes from OpenCode 2.5.1's ACP agent: a read's image as an image block, apply_patch's patchText, code mode.
test("OpenCode's image reads, patches, code mode and skills", () => {
  const img = run([
    { sessionUpdate: 'tool_call', toolCallId: 'i', name: 'read', kind: 'read', title: 'read', status: 'pending', rawInput: { filePath: '/tmp/yt-home.png' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'i', status: 'completed', content: [text('Image read successfully'), { type: 'content', content: { type: 'image', mimeType: 'image/png', data: 'iVBO' } }], rawOutput: {} },
  ])
  assert.deepEqual(img.results[0]!.content, [{ type: 'text', text: 'Image read successfully' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBO' } }])
  const patch = '*** Begin Patch\n*** Update File: src/config.ts\n@@\n export const PORT = 1\n-export const A = 1\n+export const A = 2\n*** Add File: src/auth.ts\n+export const KEY = 1\n*** End Patch'
  assert.deepEqual(claudeTool({ toolCallId: 'p', name: 'apply_patch', kind: 'edit', rawInput: { patchText: patch } }), { name: 'MultiEdit', input: { file_path: 'src/config.ts', edits: [
    { file_path: 'src/config.ts', old_string: 'export const PORT = 1\nexport const A = 1', new_string: 'export const PORT = 1\nexport const A = 2' },
    { file_path: 'src/auth.ts', old_string: '', new_string: 'export const KEY = 1' },
  ] } })
  assert.deepEqual(claudeTool({ toolCallId: 'x', name: 'execute', kind: 'other', rawInput: { code: 'return await tools.providers.list()' } }), { name: 'execute', input: { code: 'return await tools.providers.list()' } })
  assert.deepEqual(claudeTool({ toolCallId: 's', name: 'skill', kind: 'other', rawInput: { name: 'devdash' } }), { name: 'Skill', input: { skill: 'devdash' } })
})

test('diffs are cut to the change; a patch splits into its files and hunks', () => {
  assert.deepEqual(trimDiff('a\nb\nc\nd\ne\nf\ng\nh', 'a\nb\nc\nd\nE\nf\ng\nh', 1), { old_string: 'd\ne\nf', new_string: 'd\nE\nf' })
  assert.deepEqual(trimDiff('', 'new'), { old_string: '', new_string: 'new' })
  assert.deepEqual(patchEdits('*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n@@\n-p\n+q\n*** End Patch').map((e) => [e.old_string, e.new_string]), [['x', 'y'], ['p', 'q']])
})

test('every file a change names reaches the guest gate: a move, a diff without text, a location without a diff', () => {
  const moved = claudeTool({ toolCallId: 'p', name: 'apply_patch', kind: 'edit', rawInput: { patchText: '*** Begin Patch\n*** Update File: a.ts\n*** Move to: /home/x/.ssh/authorized_keys\n@@\n-x\n+y\n*** End Patch' } })
  assert.deepEqual((moved.input.edits as { file_path: string }[]).map((e) => e.file_path), ['/home/x/.ssh/authorized_keys', 'a.ts'])
  const codex = claudeTool({ toolCallId: 'p', kind: 'edit', title: 'Editing files', locations: [{ path: '/w/a.py' }, { path: '/w/big.bin' }, { path: '/w/new-name.py' }],
    content: [{ type: 'diff', path: '/w/a.py', oldText: 'x', newText: 'y' }, { type: 'diff', path: '/w/new-name.py', oldText: '', newText: '' }] })
  assert.deepEqual((codex.input.edits as { file_path: string }[]).map((e) => e.file_path), ['/w/a.py', '/w/new-name.py', '/w/big.bin'])
})

test("a held step comes after what was said while it was held; shell output is only tidied at its start; long reads are tidied before they're cut", () => {
  const kept: Record<string, unknown>[] = []
  const t = new Transcriber((msg, live) => { if (!live) kept.push(msg) }, { model: () => null, mcpServers: [], sessionId: 's' })
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'w', kind: 'search', title: 'Web search', status: 'in_progress', rawInput: { type: 'webSearch', id: 'w', query: '', action: null } })
  t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Searching.' } })
  t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'w', status: 'completed', rawInput: { type: 'webSearch', id: 'w', query: 'q', action: { type: 'search', query: 'q' } } })
  const types = kept.map((m) => ((m.message as { content: { type: string }[] }).content[0]!.type))
  assert.deepEqual(types, ['text', 'tool_use', 'tool_result'])

  assert.deepEqual(tidyOutput('Bash', 'log line\nCommand exited with code 2.\n\nmore'), { text: 'log line\nCommand exited with code 2.\n\nmore', error: false })
  assert.deepEqual(tidyOutput('Bash', "The tool's output was truncated due to being too long.\n\nHere is a preview with the middle of the output truncated:\nCommand exited with code 0.\n\nCommand output:\nok"),
    { text: "The tool's output was truncated due to being too long.\n\nHere is a preview with the middle of the output truncated:\nok", error: false })
  const long = run([
    { sessionUpdate: 'tool_call', toolCallId: 'r', name: 'read', kind: 'read', status: 'pending', rawInput: { filePath: '/w/big.txt' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'r', status: 'completed', content: [text(Array.from({ length: 9000 }, (_, k) => `${k + 1}: line ${k + 1}`).join('\n'))] },
  ])
  assert.match(String(long.results[0]!.content), /^1\tline 1\n2\tline 2[\s\S]*\(cut: /)
})

test('a turn of ACP updates becomes the messages Claude Code would send', () => {
  const out: { msg: Record<string, unknown>; live?: boolean }[] = []
  const t = new Transcriber((msg, live) => out.push({ msg, live }), { model: () => 'anthropic/claude-sonnet-4-5', mcpServers: ['devdash'], sessionId: 'ses_1' })
  t.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Let me look.' } })
  t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking ' } })
  t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the files.' } })
  // A tool call without its input yet waits; its update brings the input, then the result.
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'bash', kind: 'execute', status: 'pending', title: 'bash', rawInput: { cwd: '/x' } })
  t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress', rawInput: { command: 'ls' } })
  t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'a.ts' } }] })
  t.update({ sessionUpdate: 'plan', entries: [{ content: 'Fix it', status: 'pending', priority: 'high' }] })
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'read', status: 'in_progress', rawInput: { filePath: '/a.ts' } })
  t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } })
  t.end({ stopReason: 'end_turn', durationMs: 1200, costUsd: 0.02, usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50 }, fresh: true })

  const kept = out.filter((o) => !o.live).map((o) => o.msg)
  const live = out.filter((o) => o.live).map((o) => o.msg)
  assert.equal(live.length, 3) // the text deltas
  assert.deepEqual(live[0], { type: 'stream_event', parent_tool_use_id: null, session_id: 'ses_1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Checking ' } } })
  const content = (m: Record<string, unknown>) => (m.message as { content: Record<string, unknown>[] } | undefined)?.content as Record<string, unknown>[]
  assert.deepEqual(kept.map((m) => [m.type, content(m)?.map((c) => c.type)]), [
    ['assistant', ['thinking', 'text']],
    ['assistant', ['tool_use']], ['user', ['tool_result']],
    ['assistant', ['tool_use']], ['user', ['tool_result']], // the plan, as TodoWrite
    ['assistant', ['tool_use']], // the read, still running at the end of the turn...
    ['assistant', ['text']],
    ['user', ['tool_result']], // ...is closed
    ['result', undefined],
  ])
  assert.deepEqual(content(kept[0]!), [{ type: 'thinking', thinking: 'Let me look.' }, { type: 'text', text: 'Checking the files.' }])
  assert.deepEqual(content(kept[1]!)[0], { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } })
  assert.deepEqual(content(kept[2]!)[0], { type: 'tool_result', tool_use_id: 'c1', content: 'a.ts', is_error: false })
  assert.equal((content(kept[3]!)[0]!.input as { todos: unknown[] }).todos.length, 1)
  assert.equal((kept[0]!.message as { model?: string }).model, 'anthropic/claude-sonnet-4-5')
  const r = kept.at(-1)!
  assert.equal(r.subtype, 'success')
  assert.equal(r.result, 'Done.')
  assert.equal(r.total_cost_usd, 0.02)
  assert.equal(r.num_turns, 2)
  assert.deepEqual(r.usage, { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 })
  assert.equal(r.devdash_fresh, true)
})

test('a stopped turn reads as stopped, not as an error; a refusal is an error', () => {
  const out: Record<string, unknown>[] = []
  const t = new Transcriber((m, live) => { if (!live) out.push(m) }, { model: () => null, mcpServers: [], sessionId: 's' })
  t.end({ stopReason: 'cancelled', durationMs: 5, costUsd: null, fresh: false })
  assert.equal(out[0]!.terminal_reason, 'aborted_by_user')
  assert.equal(out[0]!.is_error, false)
  assert.equal('total_cost_usd' in out[0]!, false) // unknown cost stays unknown
  t.end({ stopReason: 'refusal', durationMs: 5, costUsd: null, fresh: false })
  assert.equal(out[1]!.is_error, true)
})

test("an answer's written tokens include its reasoning once, whether the agent counts it in its output or apart", () => {
  // Codex: reasoning is part of its output (total = input + output); OpenCode: apart (total counts it too).
  assert.equal(written({ totalTokens: 1300, inputTokens: 200, cachedReadTokens: 1000, outputTokens: 100, thoughtTokens: 60 }), 100)
  assert.equal(written({ totalTokens: 1360, inputTokens: 200, cachedReadTokens: 1000, outputTokens: 100, thoughtTokens: 60 }), 160)
  assert.equal(written({ inputTokens: 10, outputTokens: 2, thoughtTokens: 3 }), 5, 'no total: added')
})

test("an agent's error is said in the conversation; a reply that is only its error line is said plainly, and fails the turn", () => {
  const out: Record<string, unknown>[] = []
  const t = new Transcriber((m, live) => { if (!live) out.push(m) }, {
    model: () => null, mcpServers: [], sessionId: 's', explain: (text) => (text.includes('location') ? 'Blocked here, plainly.' : null),
  })
  const said = () => out.filter((m) => m.type === 'assistant').map((m) => (m.message as { content: { text?: string }[] }).content[0]!.text)
  t.end({ stopReason: 'error', durationMs: 5, costUsd: null, error: 'The quota ran out.', fresh: false })
  assert.deepEqual(said(), ['The quota ran out.'])
  t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ FAILED_PRECONDITION: User location is not supported.' } })
  t.end({ stopReason: 'end_turn', durationMs: 5, costUsd: null, fresh: false })
  assert.deepEqual(said(), ['The quota ran out.', 'Blocked here, plainly.'])
  const r = out.at(-1)!
  assert.deepEqual([r.is_error, r.result], [true, 'Blocked here, plainly.'])
  // The next turn starts clean.
  t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fine.' } })
  t.end({ stopReason: 'end_turn', durationMs: 5, costUsd: null, fresh: false })
  assert.equal(out.at(-1)!.is_error, false)
})

test('the JSON-RPC connection: requests get their answers, the agent asks and is answered, logs are ignored', async () => {
  const stdin = new PassThrough(), stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout }) as unknown as ChildProcess
  const notes: string[] = []
  const rpc = new Rpc(child, {
    notify: (m) => notes.push(m),
    request: async (m, p) => (m === 'session/request_permission' ? { outcome: { outcome: 'selected', optionId: String(p.pick) } } : Promise.reject(new Error('no'))),
  })
  const sent: Record<string, unknown>[] = []
  stdin.on('data', (d: Buffer) => d.toString().split('\n').filter(Boolean).forEach((l) => sent.push(JSON.parse(l))))
  const answer = rpc.request<{ sessionId: string }>('session/new', { cwd: '/x', mcpServers: [] })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(sent[0], { jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/x', mcpServers: [] } })
  stdout.write('opencode: some log line\n')
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} })}\n`)
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { sessionId: 'ses_9' } })}\n`)
  assert.deepEqual(await answer, { sessionId: 'ses_9' })
  assert.deepEqual(notes, ['session/update'])
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'p1', method: 'session/request_permission', params: { pick: 'allow-once' } })}\n`)
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'p2', method: 'fs/read_text_file', params: {} })}\n`)
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(sent[1], { jsonrpc: '2.0', id: 'p1', result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } })
  assert.equal((sent[2]!.error as { message: string }).message, 'no')
  // The process going away fails what's still waiting.
  const late = rpc.request('session/prompt', {})
  ;(child as unknown as EventEmitter).emit('exit')
  await assert.rejects(late, /stopped/)
})
