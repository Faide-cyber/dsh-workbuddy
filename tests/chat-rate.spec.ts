import { afterEach, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim } from '../src/shim.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('reports a real retry hint without classifying generic 429 as exhausted credit', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const credential = { source: 'dsh' as const, accessToken: 'fake', refreshToken: '', uid: 'fake', domain: 'www.codebuddy.cn', expiresAtMs: Date.now() + 60_000 }
  for (const [header, retryAt] of [['30', Date.now() + 30_000], ['unknown', undefined]] as const) {
    vi.stubGlobal('fetch', async () => new Response('rate limited', { status: 429, headers: { 'Retry-After': header } }))
    const result = await new WorkBuddyUpstreamClient().chatStream(credential, '{}')
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
    expect(!result.ok && result.retryAt).toBe(retryAt)
    // An unrecognised body is recorded, but never as a daily model limit.
    expect(!result.ok && result.limit).toEqual({ kind: 'unknown' })
  }
})

it('associates the limit with the credential used on the wire and the requested model', async () => {
  const credential = { source: 'dsh' as const, accessToken: 'fake', refreshToken: '', uid: 'fake', domain: 'www.codebuddy.cn', expiresAtMs: Date.now() + 60_000 }
  const onLimitObserved = vi.fn()
  const resetAt = Date.now() + 30_000
  const shim = createWorkBuddyShim({
    store: {
      current: async () => credential, resolve: async () => credential,
      status: async () => ({ state: 'signed-in' }), importCredential: async value => value,
      logout: async () => {},
    },
    catalog: new WorkBuddyCatalog({ scope: 'all' }),
    client: {
      chatStream: async () => ({
        ok: false, status: 429, kind: 'soft_rate', message: 'limited', retryAt: resetAt,
        limit: { kind: 'daily_model', code: 6004, resetAt },
      }),
    },
    onLimitObserved,
  })
  try {
    await shim.ready
    const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm1', messages: [] }),
    })
    expect(response.status).toBe(429)
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(onLimitObserved).toHaveBeenCalledWith(credential, 'm1', expect.objectContaining({ kind: 'daily_model', resetAt, code: 6004 }))
    await response.text()
  } finally {
    await shim.close()
  }
})
