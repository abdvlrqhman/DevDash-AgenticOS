// The gateway uses literal proxy route IDs. ACP exposes the friendly model and thinking
// choices, then sends the selected level as a CLIProxyAPI model suffix on the wire.
export function poolModels(nativeModels, routeIds, definitions) {
  const available = new Set(routeIds)
  const models = []
  for (const model of nativeModels) {
    const control = model.capabilities?.optionDescriptors?.find(option => option.id === 'thought_level')
    const levels = control?.options ?? []
    const candidates = [model.slug, ...levels.toReversed().map(o => model.slug + '-' + o.id), model.slug + '-tiered']
    const id = candidates.find(id => available.has('antigravity/' + id))
    if (!id) continue
    const thinking = definitions.find(d => d.id === id)?.thinking?.levels ?? []
    const supported = levels.filter(o => /^[a-z0-9-]+$/.test(o.id) && thinking.includes(o.id))
    const preferred = supported.find(o => o.id === control?.currentValue) ?? supported[0]
    models.push({ id: 'antigravity/' + id, name: model.name || model.slug, levels: supported, preferred: preferred?.id })
  }
  return models
}

export function gatewayRoute(model, level = model.preferred) {
  return level ? model.id + '(' + level + ')' : model.id
}

// Model state lives in the CLI. Read its selection back on every response or update,
// including resumed sessions, before accepting another reasoning-level selection.
export function poolProtocol(models) {
  const routes = new Map()
  for (const model of models) {
    routes.set(model.id, { model, level: model.preferred })
    for (const { id } of model.levels) routes.set(gatewayRoute(model, id), { model, level: id })
  }
  const current = new Map()
  const pending = new Map()
  function request(msg) {
    const p = msg.params
    if (msg.id !== undefined && msg.method?.startsWith('session/')) pending.set(msg.id, p?.sessionId)
    if (msg.method !== 'session/set_config_option' && msg.method !== 'session/set_model') return msg
    if (p.configId === 'thought_level') {
      const model = current.get(p.sessionId)
      if (!model?.levels.some(level => level.id === p.value)) throw Error('Thinking level unavailable for this model.')
      return { ...msg, params: { ...p, configId: 'model', value: gatewayRoute(model, p.value) } }
    }
    const key = msg.method === 'session/set_model' ? 'modelId' : p.configId === 'model' ? 'value' : undefined
    if (key) {
      const model = models.find(m => m.id === p[key])
      if (model) return { ...msg, params: { ...p, [key]: gatewayRoute(model) } }
    }
    return msg
  }
  function response(msg) {
    if (msg.method && msg.method !== 'session/update') return msg
    const sessionId = msg.params?.sessionId ?? msg.result?.sessionId ?? pending.get(msg.id)
    if (!msg.method) pending.delete(msg.id)
    const result = msg.result ?? msg.params?.update
    if (!result || !sessionId) return msg
    if (Array.isArray(result.configOptions)) {
      const selector = result.configOptions.find(o => o.category === 'model')
      const selected = routes.get(selector?.currentValue)
      if (selected) {
        const { model, level } = selected
        current.set(sessionId, model)
        selector.currentValue = model.id
        selector.options = models.map(m => ({ name: m.name, value: m.id }))
        result.configOptions = result.configOptions.filter(o => o.category !== 'thought_level')
        if (model.levels.length) result.configOptions.push({ id: 'thought_level', category: 'thought_level', type: 'select',
          name: 'Thinking Level', currentValue: level, options: model.levels.map(o => ({ value: o.id, name: o.label || o.id })) })
      }
    }
    if (result.models?.availableModels && routes.has(result.models.currentModelId)) {
      result.models.currentModelId = routes.get(result.models.currentModelId).model.id
      result.models.availableModels = models.map(m => ({ modelId: m.id, name: m.name }))
    }
    return msg
  }
  return { request, response, ids: [...routes.keys()] }
}
