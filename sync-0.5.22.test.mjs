// Regression fixtures adapted from magpie-community/plugins #3097 and #3072.
// No vendor account or network; exercise the real shared 2.x adapter.
import './nonet.mjs'
import { expect, test } from 'bun:test'
import { setup, wrapFetch } from './opencode2.mjs'

function fakeContext() {
  const hooks = [], providers = []
  const ctx = {
    location: { directory: '/nowhere' },
    integration: {
      transform: async () => {},
      connection: { active: async () => undefined, resolve: async () => undefined },
    },
    provider: { transform: async fn => fn({ add: p => providers.push(p) }), reload: async () => {} },
    model: { reload: async () => {} },
    aisdk: { hook: async (name, fn, filter) => hooks.push({ name, fn, filter }) },
    session: { hook: async (name, fn, filter) => hooks.push({ name, fn, filter }) },
    event: { async *subscribe() {} },
  }
  return { ctx, hooks, providers }
}

test('chat.headers uses model.request before SDK fetch and replaces header case', async () => {
  const f = fakeContext(), calls = []
  const stop = await setup(f.ctx, { P: async () => ({
    config: async cfg => { cfg.provider.acme = { npm: '@ai-sdk/openai-compatible', models: { m: {} } } },
    'chat.headers': async (input, output) => {
      expect(input.sessionID).toBe('ses_fixture')
      expect(input.provider.info.id).toBe('acme')
      output.headers['user-agent'] = 'fixture-agent'
      output.headers['x-fixture-session'] = input.sessionID
    },
  }) })
  try {
    expect(f.hooks.some(h => h.name === 'http.request')).toBe(false)
    const hook = f.hooks.find(h => h.name === 'model.request' && h.filter.providerID === 'acme')
    expect(hook).toBeDefined()
    const evt = { sessionID: 'ses_fixture', agent: 'build', model: { id: 'm', providerID: 'acme' }, headers: { 'User-Agent': 'original', 'x-client': 'cli' } }
    await hook.fn(evt)
    expect(evt.headers).toEqual({ 'user-agent': 'fixture-agent', 'x-client': 'cli', 'x-fixture-session': 'ses_fixture' })
    const send = wrapFetch(async (url, init) => { calls.push(Object.fromEntries(new Headers(init.headers))); return new Response('ok') }, '', async () => ({}))
    await send('https://fixture.invalid/v1/chat', { method: 'POST', body: '{}', headers: evt.headers })
    expect(calls).toEqual([{ 'user-agent': 'fixture-agent', 'x-client': 'cli', 'x-fixture-session': 'ses_fixture' }])
  } finally { stop() }
})

test('versioned reasoning options reach the SDK and existing/no settings are preserved', async () => {
  const f = fakeContext()
  const stop = await setup(f.ctx, { P: async () => ({
    config: async cfg => {
      cfg.provider.acme = { npm: '@ai-sdk/openai-compatible', models: { m: {}, claude: { provider: { npm: '@ai-sdk/anthropic' } } } }
    },
  }) })
  try {
    const { info, models } = f.providers[0]
    const hook = f.hooks.find(h => h.name === 'language' && h.filter.providerID === 'acme')
    expect(hook).toBeDefined()
    const asked = async (id, providerOptions) => {
      const model = { package: info.package, ...models.find(m => m.id === id) }
      const seen = []
      const evt = { model, options: {}, sdk: { languageModel: modelId => ({ modelId, providerOptionsName: 'acme', doStream: async o => seen.push(o) }) } }
      await hook.fn(evt)
      expect(evt.language.modelId).toBe(id)
      await evt.language.doStream({ prompt: [], providerOptions })
      return seen[0]
    }
    expect((await asked('m', { 'openai-compatible@2.0.41': { reasoningEffort: 'medium' } })).providerOptions).toEqual({ acme: { reasoningEffort: 'medium' } })
    expect((await asked('claude', { 'anthropic@ai-v6': { effort: 'low' } })).providerOptions).toEqual({ anthropic: { effort: 'low' } })
    expect((await asked('m', { acme: { reasoningEffort: 'low' } })).providerOptions).toEqual({ acme: { reasoningEffort: 'low' } })
    expect((await asked('m', undefined)).providerOptions).toBeUndefined()
  } finally { stop() }
})
