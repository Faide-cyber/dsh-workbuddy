import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createWorkBuddyShim } from '../src/shim.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

const cleanup: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanup.length > 0) {
    const path = cleanup.pop()
    if (path !== undefined) await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

const credential = (token: string): WorkBuddyCredential => ({
  accessToken: token, refreshToken: '', expiresAtMs: Date.now() + 3_600_000,
  domain: 'www.codebuddy.cn', uid: token, source: 'dsh',
})

const okStream = (): Response => new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
  status: 200,
  headers: { 'content-type': 'text/event-stream' },
})

const refusal = (code: number, body: string): object => ({
  ok: false, status: 429, kind: 'soft_rate', message: body,
  limit: { kind: code === 14003 ? 'model_busy' : 'daily_model', code, resetAt: Date.now() + 30_000 },
})

it('retries the same request on a whitelisted backup before any error reaches the caller', async () => {
  const first = credential('token-a')
  const second = credential('token-b')
  const seen: string[] = []
  const failovers: string[] = []
  let active = 'a'
  const store = {
    current: async () => active === 'a' ? first : second,
    resolve: async () => active === 'a' ? first : second,
    status: async () => ({ state: 'signed-in' as const }),
    importCredential: async (value: WorkBuddyCredential) => value,
    logout: async () => {},
    selectedId: () => active === 'a' ? 'a' : 'b',
    findBackupFor: async () => 'b',
    resolveFor: async () => second,
    select: async (id: string) => { active = id === 'a' ? 'a' : 'b' },
  }
  const shim = createWorkBuddyShim({
    store,
    catalog: new WorkBuddyCatalog({ scope: 'all' }),
    client: {
      chatStream: async (cred: WorkBuddyCredential) => {
        seen.push(cred.accessToken)
        return cred.accessToken === 'token-a'
          ? { ok: false, status: 429, kind: 'soft_rate', message: '6004', limit: { kind: 'daily_model', code: 6004, resetAt: Date.now() + 60_000 } }
          : { ok: true, response: okStream() }
      },
    },
    resolveFailover: async (_model, _trigger, tried) => {
      expect(tried).toContain('a')
      return { accountId: 'b', credential: second }
    },
    onFailoverSuccess: async (from, to) => { failovers.push(`${from}->${to}`) },
  })
  try {
    await shim.ready
    const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm1', messages: [] }),
    })
    // The caller sees a normal answer, not a 429.
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('[DONE]')
    expect(seen).toEqual(['token-a', 'token-b'])
    expect(failovers).toEqual(['a->b'])
  } finally {
    await shim.close()
  }
})

it('does not loop forever and returns the last refusal when every backup is out', async () => {
  const a = credential('a')
  const b = credential('b')
  let calls = 0
  const shim = createWorkBuddyShim({
    store: {
      current: async () => a, resolve: async () => a,
      status: async () => ({ state: 'signed-in' as const }), importCredential: async (value: WorkBuddyCredential) => value,
      logout: async () => {},
      selectedId: () => 'a', findBackupFor: async () => undefined, resolveFor: async () => b, select: async () => {},
    },
    catalog: new WorkBuddyCatalog({ scope: 'all' }),
    client: {
      chatStream: async (cred) => {
        calls += 1
        return { ok: false, status: 429, kind: 'soft_rate', message: 'busy', limit: { kind: 'model_busy', code: 14003, resetAt: Date.now() + 30_000 } }
      },
    },
    // A buggy resolver that keeps returning b must still terminate: tried grows.
    resolveFailover: async () => ({ accountId: 'b', credential: b }),
  })
  try {
    await shim.ready
    const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm1', messages: [] }),
    })
    expect(response.status).toBe(429)
    // One attempt on a, one on b, then stop (tried contains both).
    expect(calls).toBe(2)
    await response.text()
  } finally {
    await shim.close()
  }
})
