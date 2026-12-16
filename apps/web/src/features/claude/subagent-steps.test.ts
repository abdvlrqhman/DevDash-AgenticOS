import { test } from 'node:test'
import assert from 'node:assert/strict'
import { subagentSteps } from './subagent-steps.ts'
import type { Block } from './transcript'

test("a subagent's panel: its own conversation, else the steps under its Task step (OpenCode's)", () => {
  const step: Block = { kind: 'tool', key: 'r', id: 'read-1', name: 'Read', input: {}, children: [] }
  const task: Block = { kind: 'tool', key: 't', id: 'task-1', name: 'Task', input: {}, children: [step] }
  const blocks: Block[] = [{ kind: 'text', key: 'x', text: 'On it.' }, task]
  assert.deepEqual(subagentSteps([], blocks, 'task-1'), [step])
  const own: Block[] = [{ kind: 'text', key: 'o', text: 'Its own transcript' }]
  assert.deepEqual(subagentSteps(own, blocks, 'task-1'), own)
  assert.deepEqual(subagentSteps([], blocks, 'gone'), [])
})
