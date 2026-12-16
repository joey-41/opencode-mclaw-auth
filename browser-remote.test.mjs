import './nonet.mjs'
import { expect, test } from 'bun:test'
import { cdpConfig } from './browser.mjs'
import { MclawAuthPlugin, _internal } from './index.mjs'
import { fakeUpstream, json, PHONE_A, TICKET_A } from './fake.mjs'

const endpoint = 'http://127.0.0.1:9222/'
const gate = () => {
  let open
  const done = new Promise(resolve => { open = resolve })
  return { done, open }
}
const cookie = { value: TICKET_A, expiresMs: 0 }
const savedAuth = {
  type: 'oauth', refresh: 'browser', access: TICKET_A,
  metadata: { browserContextId: 'before-restart', email: PHONE_A },
}

async function withRemote(browser, run, address = endpoint) {
  _internal.resetModelCache()
  const upstream = fakeUpstream()
  try {
    const plugin = await MclawAuthPlugin({}, {
      base: upstream.origin,
      signinEnv: { MCLAW_BROWSER_CDP: address },
      browserModule: {
        cdpConfig,
        startBrowserHarvest() { throw new Error('remote presets must not use a local profile') },
        browserRefreshHarvest() { throw new Error('remote accounts must not use a local profile') },
        ...browser,
      },
    })
    await run(plugin, upstream)
  } finally {
    upstream.close()
    _internal.resetModelCache()
  }
}

test('configured CDP sign-in keeps the chat key out of account metadata and resolves it for chat', async () => {
  let closed = 0, aborted = 0
  await withRemote({
    startCdpHarvest({ cdpURL }) {
      expect(cdpURL).toBe(endpoint)
      return {
        promise: Promise.resolve({
          browserContextId: 'fresh-context', cookie, pages: async () => ['about:blank'],
          close: async () => { closed++ },
        }),
        abort: async () => { aborted++ },
      }
    },
  }, async (plugin, upstream) => {
    expect(plugin.auth.methods[0].prompts).toBeUndefined()
    const flow = await plugin.auth.methods[0].authorize({})
    const account = await flow.callback()
    expect(account).toMatchObject({ type: 'success', refresh: 'browser', access: TICKET_A })
    expect(account.metadata).toEqual({ browserContextId: 'fresh-context', email: PHONE_A })
    expect(closed).toBe(1)
    expect(aborted).toBe(0)

    upstream.route('POST /v1/chat/completions', () => json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }))
    const chat = await plugin.auth.loader(async () => ({ ...account, type: 'oauth' }))
    const response = await chat.fetch(chat.baseURL + '/chat/completions', { method: 'POST' })
    expect(response.ok).toBe(true)
    expect(upstream.seen.find(r => r.path === '/v1/chat/completions').headers.get('authorization')).toBe('Bearer na-test-key')
  })
})

test('cancelling remote sign-in while the last page check is pending never accepts the account', async () => {
  const waiting = gate(), finish = gate()
  const controller = new AbortController()
  let closed = 0, aborted = 0
  await withRemote({
    startCdpHarvest() {
      return {
        promise: Promise.resolve({
          browserContextId: 'unaccepted-context', cookie,
          pages: async () => { waiting.open(); await finish.done; return ['about:blank'] },
          close: async () => { closed++ },
        }),
        abort: async () => { aborted++ },
      }
    },
  }, async plugin => {
    const flow = await plugin.auth.methods[0].authorize({})
    const result = flow.callback(undefined, { signal: controller.signal })
    await waiting.done
    controller.abort()
    finish.open()
    expect(await result).toEqual({ type: 'failed', error: '登录已取消' })
    expect([aborted, closed]).toEqual([1, 0])
  })
})

test('remote account renewal shares concurrent verification and saves its replacement context once', async () => {
  const waiting = gate(), finish = gate()
  let recoveries = 0
  await withRemote({
    async browserCdpRefreshHarvest({ cdpURL, browserContextId, access, verify }) {
      recoveries++
      expect([cdpURL, browserContextId, access]).toEqual([endpoint, 'before-restart', TICKET_A])
      waiting.open()
      await finish.done
      return verify(cookie, 'after-restart')
    },
  }, async (plugin, upstream) => {
    const first = plugin.auth.refresh(savedAuth)
    await waiting.done
    const second = plugin.auth.refresh({ ...savedAuth })
    finish.open()
    const expected = { ...savedAuth.metadata, browserContextId: 'after-restart' }
    expect((await first).metadata).toEqual(expected)
    expect((await second).metadata).toEqual(expected)
    expect(recoveries).toBe(1)
    expect(upstream.seen.filter(r => r.path === '/api/llm/apikey/get')).toHaveLength(1)
  })
})

test('a temporarily rejected renewal keeps the saved account and a retry can recover', async () => {
  let attempts = 0
  await withRemote({
    async browserCdpRefreshHarvest({ verify }) {
      return verify(cookie, 'new-context-' + ++attempts)
    },
  }, async (plugin, upstream) => {
    upstream.route('POST /api/llm/apikey/get', () => json({ success: false, code: '01000002', message: 'invalid' }, 401))
    await expect(plugin.auth.refresh(savedAuth)).rejects.toMatchObject({ signIn: 'expired' })
    expect(savedAuth.metadata.browserContextId).toBe('before-restart')
    upstream.route('POST /api/llm/apikey/get', () => json({ success: true, data: { apikey: 'na-test-key', modelList: [] } }))
    expect((await plugin.auth.refresh(savedAuth)).metadata.browserContextId).toBe('new-context-2')
  })
})
