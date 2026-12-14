import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shapeSubagent, subagentIdFor } from './claude.ts'

test('subagentIdFor finds the subagent whose meta.toolUseId matches the Task tool_use', () => {
  const metas = [
    { agentId: 'a111', meta: { agentType: 'Explore', description: 'look around', toolUseId: 'toolu_A' } },
    { agentId: 'b222', meta: { agentType: 'Plan', description: 'design it', toolUseId: 'toolu_B' } },
  ]
  assert.equal(subagentIdFor(metas, 'toolu_B'), 'b222')
  assert.equal(subagentIdFor(metas, 'toolu_A'), 'a111')
  assert.equal(subagentIdFor(metas, 'toolu_missing'), null) // not spawned yet, or not ours
  assert.equal(subagentIdFor([], 'toolu_A'), null)
  assert.equal(subagentIdFor(metas, { agentId: 'b222' }), 'b222', 'a background task names its subagent directly')
  assert.equal(subagentIdFor(metas, { agentId: 'zzz' }), null)
})

test('shapeSubagent keeps only user/assistant messages, parent_tool_use_id null, timestamps kept', () => {
  // The real on-disk shape: a string task prompt, Claude Code `attachment` bookkeeping lines, an assistant turn with a
  // tool_use, and a user turn carrying its tool_result. Everything has isSidechain + parentUuid, no parent_tool_use_id.
  const lines = [
    { type: 'user', uuid: 'u0', parentUuid: null, isSidechain: true, message: { role: 'user', content: 'Explore the repo' }, timestamp: 't0' },
    { type: 'attachment', uuid: 'att1', parentUuid: 'u0', isSidechain: true },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u0', isSidechain: true, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Grep', input: {} }] }, timestamp: 't1' },
    { type: 'user', uuid: 'u1', parentUuid: 'a1', isSidechain: true, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'found it' }] }, timestamp: 't2' },
    { type: 'system', uuid: 's1', subtype: 'something' }, // dropped
    { type: 'assistant', uuid: 'a2', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, timestamp: 't3' },
  ]
  const out = shapeSubagent(lines)
  assert.deepEqual(out.map((m) => m.uuid), ['u0', 'a1', 'u1', 'a2']) // attachment and system lines gone, order kept
  assert.ok(out.every((m) => m.parent_tool_use_id === null)) // the subagent's own thread is the top level here
  assert.deepEqual(out.map((m) => m.timestamp), ['t0', 't1', 't2', 't3']) // timestamps preserved for the web
  assert.deepEqual((out[0]!.message as { content: unknown }).content, 'Explore the repo') // the tool call/result shape is untouched
})

test('shapeSubagent drops lines with no message or no uuid', () => {
  const lines = [
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } },
    { type: 'assistant', message: { role: 'assistant', content: [] } }, // no uuid
    { type: 'user', uuid: 'u1' }, // no message
  ]
  assert.deepEqual(shapeSubagent(lines).map((m) => m.uuid), ['a1'])
})

test('shapeSubagent shows a message sent to it while it worked (a queued_command attachment) as a prompt, in place', () => {
  const lines = [
    { type: 'user', uuid: 'u0', isSidechain: true, message: { role: 'user', content: 'Build the bar' }, timestamp: 't0' },
    { type: 'assistant', uuid: 'a1', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'On it' }] }, timestamp: 't1' },
    { type: 'attachment', uuid: 'q1', isSidechain: true, attachment: { type: 'queued_command', prompt: 'Also let teammates see it' }, timestamp: 't2' },
    { type: 'attachment', uuid: 'x1', isSidechain: true, attachment: { type: 'todo_reminder' } }, // other bookkeeping stays out
    { type: 'assistant', uuid: 'a2', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'Added' }] }, timestamp: 't3' },
  ]
  const out = shapeSubagent(lines)
  assert.deepEqual(out.map((m) => [m.uuid, m.type]), [['u0', 'user'], ['a1', 'assistant'], ['q1', 'user'], ['a2', 'assistant']])
  assert.equal((out[2]!.message as { content: unknown }).content, 'Also let teammates see it')
  assert.equal(out[2]!.timestamp, 't2')
})
