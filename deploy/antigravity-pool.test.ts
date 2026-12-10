import assert from 'node:assert/strict'
import { test } from 'node:test'
import { poolModels, poolProtocol } from './account-pool-bin/antigravity-catalog.mjs'

test('the Antigravity pool presents native choices and sends an explicit routed effort per session', () => {
  const native = [{ slug: 'gemini-example', name: 'Gemini Example', capabilities: {
    optionDescriptors: [{ id: 'thought_level', currentValue: 'high',
      options: ['low', 'high', 'xhigh'].map(id => ({ id, label: id })) }],
  } }]
  const id = 'antigravity/gemini-example-tiered'
  const catalog = poolModels(native, [id, 'antigravity/gemini-old'], [
    { id: 'gemini-example-tiered', thinking: { levels: ['low', 'high'] } },
  ])
  const adapter = poolProtocol(catalog)
  assert.deepEqual(adapter.ids, [id, id + '(low)', id + '(high)'])
  const result = adapter.response({ id: 1, result: { sessionId: 's', configOptions: [
    { id: 'model', category: 'model', currentValue: id + '(high)', options: [] },
  ] } }).result
  assert.deepEqual(result.configOptions[0].options, [{ value: id, name: 'Gemini Example' }])
  assert.deepEqual(result.configOptions[1].options.map((o: { value: string }) => o.value), ['low', 'high'])
  const selection = { id: 3, method: 'session/set_config_option', params: { sessionId: 's', configId: 'thought_level', value: 'low' } }
  assert.equal(adapter.request(selection).params.value, id + '(low)')
  assert.throws(() => adapter.request({ ...selection, params: { ...selection.params, value: 'xhigh' } }))
})
