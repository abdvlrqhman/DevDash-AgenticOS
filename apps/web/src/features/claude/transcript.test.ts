import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildTranscript, mergePage, mergeRaw, subagents, touchedFiles, type Raw, type ToolBlock } from './transcript.ts'

const msgs: Raw[] = [
  { type: 'user', uuid: 'u1', message: { role: 'user', content: 'Fix the login crash' } },
  { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'thinking', thinking: 'look at auth' }, { type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Task', input: { description: 'search' } }] } },
  { type: 'assistant', uuid: 'a2', parent_tool_use_id: 't1', message: { content: [{ type: 'tool_use', id: 't2', name: 'Grep', input: { pattern: 'refresh' } }] } },
  { type: 'user', uuid: 'u2', parent_tool_use_id: 't1', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'auth.dart:42' }] } },
  { type: 'user', uuid: 'u3', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'found it' }], is_error: false }] } },
  { type: 'user', uuid: 'u4', message: { content: '<command-name>/compact</command-name>' } },
  { type: 'user', uuid: 'u5', message: { content: '<local-command-stdout>Compacted</local-command-stdout>' } },
  { type: 'result', uuid: 'r1', subtype: 'success', duration_ms: 4200, total_cost_usd: 0.03 },
]

test('builds user, thinking, text, nested tool calls with results, commands and the result footer', () => {
  const b = buildTranscript(msgs)
  assert.deepEqual(b.map((x) => x.kind), ['user', 'thinking', 'text', 'tool', 'command', 'result'])
  const task = b[3]!
  assert.ok(task.kind === 'tool')
  assert.equal(task.result?.text, 'found it')
  assert.equal(task.children.length, 1, 'subagent step nests under the Task call')
  const grep = task.children[0]!
  assert.ok(grep.kind === 'tool' && grep.result?.text === 'auth.dart:42')
  const cmd = b[4]!
  assert.ok(cmd.kind === 'command' && cmd.name === '/compact' && cmd.output === 'Compacted')
  const res = b[5]!
  assert.ok(res.kind === 'result' && res.ok && res.seconds === 4)
})

test('merging live messages skips ones already in the transcript', () => {
  const merged = mergeRaw(msgs.slice(0, 2), [msgs[1]!, msgs[2]!])
  assert.deepEqual(merged.map((m) => m.uuid), ['u1', 'a1', 'a2'])
})

test('a fresh latest page slides: an exchange that dropped out of it stays above, not after the new prompt', () => {
  const turn = (n: number, day: number): Raw[] => [
    { type: 'user', uuid: `p${n}`, timestamp: `2026-10-${day}T10:0${n}:00Z`, message: { role: 'user', content: `prompt ${n}` } },
    { type: 'assistant', uuid: `a${n}`, timestamp: `2026-10-${day}T10:0${n}:30Z`, message: { content: [{ type: 'text', text: `answer ${n}` }] } },
  ]
  // The view had the page p1..p2 (yesterday) and the prompt just sent; a refetch brings the page p2..p3.
  const have = [...turn(1, 11), ...turn(2, 11), ...turn(3, 12), { type: 'assistant', uuid: 'live', timestamp: '2026-10-12T10:09:00Z', message: { content: [] } }]
  const page = [...turn(2, 11), ...turn(3, 12)]
  assert.deepEqual(mergePage(have, page).map((m) => m.uuid), ['p1', 'a1', 'p2', 'a2', 'p3', 'a3', 'live'])
  // Nothing in common: older messages go above by time, newer ones after.
  assert.deepEqual(mergePage(turn(1, 10), page).map((m) => m.uuid), ['p1', 'a1', 'p2', 'a2', 'p3', 'a3'])
  assert.deepEqual(mergePage(turn(4, 13), page).map((m) => m.uuid), ['p2', 'a2', 'p3', 'a3', 'p4', 'a4'])
})

test('a message Claude Code ran together with the one before it goes once a page shows them as one prompt', () => {
  // Sent close together, each shown under its own id; Claude Code wrote them as one prompt that names the other.
  const have: Raw[] = [
    { type: 'user', uuid: 'm1', message: { role: 'user', content: 'first' } },
    { type: 'user', uuid: 'm2', message: { role: 'user', content: 'second' } },
  ]
  const page: Raw[] = [{ type: 'user', uuid: 'm1', mergedSendUuids: ['m2'], message: { role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] } }]
  assert.deepEqual(mergePage(have, page).map((m) => m.uuid), ['m1'])
})

test('images in user messages become data URLs', () => {
  const b = buildTranscript([{ type: 'user', uuid: 'x', message: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }, { type: 'text', text: 'this' }] } }])
  assert.ok(b[0]!.kind === 'user' && b[0]!.images[0] === 'data:image/png;base64,AAA')
})

test('a note Claude Code adds for the model shows its content: an image inline, text as a preview with the full text on tap', () => {
  const b = buildTranscript([
    // A synthetic note that is only an image: its picture must survive, not be dropped for a bare label.
    { type: 'user', uuid: 'n1', isSynthetic: true, message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBB' } }] } },
    // A non-human note with text: the first line labels it, the whole thing stays reachable as detail.
    { type: 'user', uuid: 'n2', origin: { kind: 'hook' }, message: { role: 'user', content: 'Reminder line one\nmore detail here' } },
  ] as never)
  assert.deepEqual(b.map((x) => x.kind), ['event', 'event'])
  const img = b[0]!, txt = b[1]!
  assert.ok(img.kind === 'event' && img.images?.[0] === 'data:image/png;base64,BBB' && img.text === 'Claude Code added an image')
  assert.ok(txt.kind === 'event' && txt.text === 'Reminder line one' && txt.detail === 'Reminder line one\nmore detail here')
})

test('side panel facts: latest to-dos and changed files with line counts, including subagent edits', async () => {
  const { sessionFacts } = await import('./transcript.ts')
  const b = buildTranscript([
    { type: 'assistant', uuid: 'a', message: { content: [
      { type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: [{ content: 'old', status: 'pending' }] } },
      { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/p/a.ts', old_string: 'x', new_string: 'y\nz' } },
      { type: 'tool_use', id: 't3', name: 'Task', input: {} },
    ] } },
    { type: 'assistant', uuid: 'b', parent_tool_use_id: 't3', message: { content: [{ type: 'tool_use', id: 't4', name: 'Write', input: { file_path: '/p/b.ts', content: '1\n2\n3' } }] } },
    { type: 'assistant', uuid: 'c', message: { content: [{ type: 'tool_use', id: 't5', name: 'TodoWrite', input: { todos: [{ content: 'new', status: 'completed' }] } }] } },
  ])
  const f = sessionFacts(b)
  assert.equal(f.todos[0]!.content, 'new')
  assert.deepEqual(f.files.map((x) => [x.path, x.added, x.removed]), [['/p/a.ts', 2, 1], ['/p/b.ts', 3, 0]])
})

test("side panel facts: another agent's patch counts against each file it names", async () => {
  const { sessionFacts } = await import('./transcript.ts')
  const f = sessionFacts(buildTranscript([{ type: 'assistant', uuid: 'a', message: { content: [{ type: 'tool_use', id: 't', name: 'MultiEdit', input: { file_path: '/p/a.py', edits: [
    { file_path: '/p/a.py', old_string: 'x', new_string: 'y' }, { file_path: '/p/a.py', old_string: 'p', new_string: 'q\nr' }, { file_path: '/p/keep.md', old_string: '', new_string: '# Kept' },
  ] } }] } }]))
  assert.deepEqual(f.files.map((x) => [x.path, x.added, x.removed, x.writes]), [['/p/a.py', 3, 2, 1], ['/p/keep.md', 1, 0, 1]])
})

test('system reminders are not shown as the person\'s words', () => {
  const blocks = buildTranscript([
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'fix the build<system-reminder>internal note for the model</system-reminder>' } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: '<system-reminder>only a reminder</system-reminder>' } },
    { type: 'user', uuid: 'u3', message: { role: 'user', content: '<task-notification><status>completed</status><summary>Background command &quot;gh run watch&quot; completed (exit code 0)</summary></task-notification>' } },
  ] as never)
  assert.deepEqual(blocks.map((b) => b.kind), ['user', 'event'])
  assert.equal((blocks[0] as { text: string }).text, 'fix the build')
  assert.equal((blocks[1] as { text: string }).text, 'Background command "gh run watch" completed (exit code 0)')
})

test('touchedFiles: what Claude worked on, most recent first, from its file tools and the full paths in its commands', () => {
  const raws: Raw[] = [
    { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/srv/p/docs/A.md', content: 'x' } }] } },
    { type: 'assistant', uuid: 'a2', message: { content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: "magick in.png -resize 512 /srv/p/builds/store/1-app-icon-512.png && ls '/srv/p/builds/store'" } }] } },
    { type: 'assistant', uuid: 'a3', message: { content: [{ type: 'tool_use', id: 't3', name: 'Read', input: { file_path: '/srv/p/docs/A.md' } }] } },
  ]
  assert.deepEqual(touchedFiles(buildTranscript(raws)), ['/srv/p/docs/A.md', '/srv/p/builds/store/1-app-icon-512.png'])
})

test("the page the personal agent's panel adds to a message isn't shown as the person's words", () => {
  const blocks = buildTranscript([{ type: 'user', uuid: 'u1', message: { role: 'user', content: '<devdash-page path="/tasks/shop/12" title="Fix login"/>\n\nWhat is left here?' } }])
  assert.deepEqual(blocks.map((b) => b.kind === 'user' && b.text), ['What is left here?'])
})

test("a message the agent hasn't taken in yet shows as queued, one it never got as not delivered", () => {
  const blocks = buildTranscript([
    { type: 'user', uuid: 'u1', message: { role: 'user', content: '/goal ship it' }, devdash_queued: true },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: 'and add tests' }, devdash_lost: true },
    { type: 'user', uuid: 'u3', message: { role: 'user', content: 'plain' } },
  ])
  assert.deepEqual(blocks.map((b) => b.kind === 'user' && b.state), ['queued', 'lost', undefined])
})

test('a <voice> block is a spoken line only in reply to a spoken message; otherwise its text shows once, plainly', async () => {
  const { lastTurnSpoken } = await import('./transcript.ts')
  const user = (text: string, uuid: string): Raw => ({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } } as Raw)
  const reply = (text: string, uuid: string): Raw => ({ type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] } } as Raw)
  const voiceMsg = '<devdash-page path="/" title="Home"/>\n<devdash-voice lang="ar"/>\n<system-reminder>voice rules</system-reminder>\n\nشوف الـ tasks'
  // A long history full of voice turns, then a typed message and a wake-up whose replies imitate the voice pattern.
  const raws: Raw[] = []
  for (let i = 0; i < 20; i++) raws.push(user(voiceMsg, `u${i}`), reply(`<voice>رد رقم ${i}.</voice>\n\nتفاصيل.`, `a${i}`))
  raws.push(user('<devdash-page path="/tasks" title="Tasks"/>\n\nwhat about the shop?', 'typed'), reply('<voice>[chuckling] The shop is fine.</voice>\n\nAll green.', 'r1'))
  raws.push(user('<system-reminder>Sessions you follow changed.</system-reminder>', 'wake'), reply('<voice>The deploy finished.</voice>', 'r2'))
  const texts = buildTranscript(raws).filter((b) => b.kind === 'text').map((b) => (b as { text: string }).text)
  assert.equal(texts[0], '<voice>رد رقم 0.</voice>\n\nتفاصيل.') // voice turns: unchanged, a spoken line plus the written part
  assert.equal(texts.at(-2), 'The shop is fine.\n\nAll green.') // typed: once, plain, no cue
  assert.equal(texts.at(-1), 'The deploy finished.') // wake-up: plain
  assert.equal(lastTurnSpoken(raws), false)
  assert.equal(lastTurnSpoken(raws.slice(0, 2)), true)
})

test("DevDash's report of a delegated task is a quiet event, not the member typing", () => {
  const raws: Raw[] = [
    { type: 'user', uuid: 'u1', timestamp: '2026-12-12T10:00:00Z', message: { content: 'review it' } },
    { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'Handing the review to Codex.' }] } },
    { type: 'result', uuid: 'r1', subtype: 'success', timestamp: '2026-12-12T10:02:00Z' },
    { type: 'user', uuid: 'u2', timestamp: '2026-12-12T10:30:00Z', message: { content: '<system-reminder>rules</system-reminder>(DevDash) Delegated task "Review" on Codex finished.\n\nIts report follows.' } },
  ]
  const blocks = buildTranscript(raws)
  const report = blocks.at(-1)!
  assert.equal(report.kind, 'event')
  assert.equal((report as { text: string }).text, 'Delegated task "Review" on Codex finished.')
})

test("the session's own subagents: its Task/Agent steps (not theirs), running ones first, then the newest", () => {
  const raw: Raw[] = [
    { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'tool_use', id: 'k1', name: 'Task', input: { description: 'Find the bug', subagent_type: 'Explore' } }] } },
    { type: 'assistant', uuid: 'a2', parent_tool_use_id: 'k1', message: { content: [{ type: 'tool_use', id: 'k9', name: 'Agent', input: { description: 'nested' } }, { type: 'tool_use', id: 'g1', name: 'Grep', input: {} }] } },
    { type: 'user', uuid: 'u1', message: { content: [{ type: 'tool_result', tool_use_id: 'k1', content: 'found', is_error: false }] } },
    { type: 'assistant', uuid: 'a3', message: { content: [{ type: 'tool_use', id: 'k2', name: 'Agent', input: { description: 'Review it', subagent_type: 'code-reviewer' } }] } },
    { type: 'user', uuid: 'u2', message: { content: [{ type: 'tool_result', tool_use_id: 'k2', content: 'Launched in the background', is_error: false }] } },
    { type: 'assistant', uuid: 'a4', message: { content: [{ type: 'tool_use', id: 'k3', name: 'Task', input: { description: 'Write tests' } }] } },
    { type: 'user', uuid: 'u3', message: { content: [{ type: 'tool_result', tool_use_id: 'k3', content: 'failed', is_error: true }] } },
    { type: 'assistant', uuid: 'a5', message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'ls' } }] } },
  ]
  const blocks = buildTranscript(raw)
  // k2 runs in the background: its task is live though its step has a result.
  const list = subagents(blocks, [{ id: 'agent-7', type: 'local_agent', description: 'Review it', toolUseId: 'k2' }], false)
  assert.deepEqual(list.map((a) => [a.toolUseId, a.running, a.failed]), [['k2', true, false], ['k3', false, true], ['k1', false, false]])
  assert.deepEqual(list[0], { toolUseId: 'k2', agentId: 'agent-7', type: 'code-reviewer', description: 'Review it', running: true, failed: false, steps: 0 })
  assert.equal(list[2]!.type, 'Explore')
  assert.equal(list[2]!.steps, 2, "its own steps, its nested subagent's call included")
  // Right after spawning: no result yet while the turn runs.
  const fresh = buildTranscript(raw.slice(0, 1))
  assert.equal(subagents(fresh, [], true)[0]!.running, true)
  assert.equal(subagents(fresh, [], false)[0]!.running, false, 'interrupted: the turn ended without its result')
})

test("a job's news and another session's message are quiet labelled events, not the member typing", () => {
  const user = (uuid: string, content: string): Raw => ({ type: 'user', uuid, message: { content } })
  const [ok, failed, peer] = buildTranscript([
    user('j1', '(DevDash) Job: `make render` finished: exit 0 after 3m 12s\n\nLast lines of its output:\n```\ndone\n```'),
    user('j2', '(DevDash) Job: `npm test` failed: exit 1 after 40s'),
    user('p1', '(DevDash) Message from session "Build the API" (Codex, id 0b4c). Not from Ann: answer with session_message to that id if it needs an answer.\n\nThe /orders endpoint is ready.'),
  ]) as { kind: string; text: string; ok: boolean; tone: string; detail?: string }[]
  assert.deepEqual([ok!.kind, ok!.tone, ok!.ok, ok!.text], ['event', 'task', true, 'Job: `make render` finished: exit 0 after 3m 12s'])
  assert.match(ok!.detail!, /Last lines of its output:\n```\ndone/)
  assert.equal(failed!.ok, false)
  assert.deepEqual([peer!.kind, peer!.tone, peer!.text, peer!.detail], ['event', 'peer', 'Message from Build the API (Codex)', 'The /orders endpoint is ready.'])
})

test("a subagent's time: from its call to its answer; a background one's while it runs, from its task's start", () => {
  const blocks = buildTranscript([
    { type: 'assistant', uuid: 'a1', timestamp: '2026-12-15T10:00:00Z', message: { content: [
      { type: 'tool_use', id: 'k1', name: 'Agent', input: { description: 'Find it', subagent_type: 'Explore' } },
      { type: 'tool_use', id: 'k2', name: 'Agent', input: { description: 'Review it', run_in_background: true } },
    ] } },
    { type: 'user', uuid: 'u1', timestamp: '2026-12-15T10:02:30Z', message: { content: [{ type: 'tool_result', tool_use_id: 'k1', content: 'Found' }] } },
    { type: 'user', uuid: 'u2', timestamp: '2026-12-15T10:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 'k2', content: 'Launched' }] } },
  ] as Raw[])
  const at = (iso: string) => Date.parse(iso)
  const [bg, fg] = subagents(blocks, [{ id: 't2', type: 'local_agent', description: 'Review it', toolUseId: 'k2', startedAt: at('2026-12-15T10:00:05Z') }], false)
  assert.deepEqual([fg!.description, fg!.startedAt, fg!.endedAt], ['Find it', at('2026-12-15T10:00:00Z'), at('2026-12-15T10:02:30Z')])
  assert.deepEqual([bg!.description, bg!.running, bg!.startedAt, bg!.endedAt], ['Review it', true, at('2026-12-15T10:00:05Z'), undefined], "its 'launched' answer isn't its end")
})

test("other agents' steps saved under their own names read as Claude Code's tools", () => {
  const use = (name: string, input: Record<string, unknown>) => ({ type: 'tool_use', id: name, name, input })
  const b = buildTranscript([{ type: 'assistant', uuid: 'a', message: { content: [
    use('update_steps', { steps: [{ status: 'done', title: 'Read the brief' }, { status: 'in_progress', title: 'Fix it' }] }),
    use('view_image', { path: '/w/check.jpg' }),
    use('invoke_subagent', { Prompt: 'List skills.', Role: 'Skill Verifier', TypeName: 'research' }),
    use('schedule', { DurationSeconds: 30, Prompt: 'Check the render.' }),
    use('skill', { id: 'opencode' }),
    use('Web search: site:sec.gov nvda', { query: 'site:sec.gov nvda ...', action: { type: 'search' } }),
    use('Open page: https://nvidianews.nvidia.com/bios', { query: 'https://nvidianews.nvidia.com/bios' }),
    use('Web search', { type: 'webSearch', id: 'exec-60eb', query: '', action: null }),
    use('Image generation', { id: 'exec-326c' }),
    use('Bash', { command: 'ls' }),
  ] } }] as Raw[]) as ToolBlock[]
  assert.deepEqual(b.map((t) => t.name), ['TodoWrite', 'Read', 'Task', 'ScheduleWakeup', 'Skill', 'WebSearch', 'WebFetch', 'WebSearch', 'generate_image', 'Bash'])
  assert.deepEqual([b[7]!.input, b[8]!.input], [{ query: '' }, {}])
  assert.deepEqual(b[0]!.input.todos, [{ content: 'Read the brief', activeForm: 'Read the brief', status: 'completed' }, { content: 'Fix it', activeForm: 'Fix it', status: 'in_progress' }])
  assert.deepEqual([b[1]!.input, b[5]!.input, b[6]!.input], [{ file_path: '/w/check.jpg' }, { query: 'site:sec.gov nvda' }, { url: 'https://nvidianews.nvidia.com/bios' }])
})

test('"Memory restored" goes on the compaction note it followed, even a message later; without a note it shows alone', () => {
  const chip = (uuid: string) => ({ type: 'system', subtype: 'memory_restored', uuid, text: 'Memory restored: 2 of your messages, plan' })
  const blocks = buildTranscript([
    { type: 'system', subtype: 'compact_boundary', uuid: 'cb' },
    { type: 'user', uuid: 'u', message: { content: [{ type: 'text', text: 'carry on' }] } },
    chip('m1'),
    chip('m2'),
  ] as Raw[])
  assert.deepEqual(blocks.map((b) => [b.kind, b.kind === 'note' ? [b.text, b.chip] : null]), [
    ['note', ['Conversation compacted to free up context', 'Memory restored: 2 of your messages, plan']],
    ['user', null],
    ['note', ['Memory restored: 2 of your messages, plan', undefined]],
  ])
})
