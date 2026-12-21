import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WorkBuddyAccountStore } from '../src/auth.ts'
import { LIMIT_MODELS_PER_ACCOUNT, readLimitFile, recordLimit, writeLimitFile } from '../src/limit-store.ts'
import type { WorkBuddyLimitObservation } from '../src/status-paths.ts'

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length > 0) {
    const path = cleanup.pop()
    // The store persists limits fire-and-forget, so a write may still land as
    // the test tears its scratch directory down.
    if (path !== undefined) await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

const credential = { accessToken: 'token', refreshToken: '', expiresAtMs: Date.now() + 3_600_000, domain: 'www.codebuddy.cn', uid: 'u', source: 'dsh' as const }

async function storeIn(dir: string): Promise<WorkBuddyAccountStore> {
  const store = new WorkBuddyAccountStore({
    region: 'cn',
    ownPath: join(dir, 'cn-auth.json'),
    desktopPath: join(dir, 'no-desktop-auth.json'),
    limitsPath: join(dir, 'limits-cn.json'),
    refresh: async value => ({ accessToken: value.accessToken, expiresInSec: 3600 }),
  })
  await store.importCredential(credential)
  return store
}

it('keeps a recorded limit across a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-limits-'))
  cleanup.push(dir)
  const first = await storeIn(dir)
  const accountId = (await first.accounts())[0]!.id
  first.observeLimit(await first.resolve(), 'm1', { kind: 'daily_model', observedAt: 1_700_000_000_000, resetAt: 1_700_100_000_000, code: 6004 })
  await new Promise(resolve => { setTimeout(resolve, 50) })

  const restored = await storeIn(dir)
  expect(await restored.limitsFor(accountId)).toEqual([
    { model: 'm1', kind: 'daily_model', observedAt: 1_700_000_000_000, resetAt: 1_700_100_000_000, code: 6004 },
  ])
  expect((await restored.composerQuota('m1')).limit).toMatchObject({ kind: 'daily_model' })
})

it('drops an account limits when that account is signed out', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-limits-'))
  cleanup.push(dir)
  const store = await storeIn(dir)
  const accountId = (await store.accounts())[0]!.id
  store.observeLimit(await store.resolve(), 'm1', { kind: 'daily_model', observedAt: 1 })
  await new Promise(resolve => { setTimeout(resolve, 50) })
  await store.logout()
  expect(await readLimitFile(join(dir, 'limits-cn.json'))).toEqual(new Map())
  const restored = await storeIn(dir)
  expect(await restored.limitsFor(accountId)).toEqual([])
})

it('caps the models recorded per account', () => {
  const accounts = new Map<string, Map<string, WorkBuddyLimitObservation>>()
  for (let index = 0; index < LIMIT_MODELS_PER_ACCOUNT + 5; index += 1) {
    recordLimit(accounts, 'a', `m${index}`, { kind: 'daily_model', observedAt: index })
  }
  const models = [...accounts.get('a')!.keys()]
  expect(models).toHaveLength(LIMIT_MODELS_PER_ACCOUNT)
  expect(models).not.toContain('m0')
  expect(models.at(-1)).toBe(`m${LIMIT_MODELS_PER_ACCOUNT + 4}`)
})

it('writes no token material and survives a damaged file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-limits-'))
  cleanup.push(dir)
  const path = join(dir, 'limits-cn.json')
  const accounts = new Map([['cn-abc', new Map([['m1', { kind: 'daily_model' as const, observedAt: 5 }]])]])
  await writeLimitFile(path, accounts)
  const raw = await readFile(path, 'utf8')
  expect(raw).not.toContain('token')
  expect(raw).not.toContain('refresh')

  // A hand-edited file with a foreign schema reads as nothing, never as garbage.
  const broken = new Map([['cn-abc', new Map([['m1', { kind: 'nope', observedAt: 5 } as unknown as WorkBuddyLimitObservation]])]])
  await writeLimitFile(path, broken)
  expect(await readLimitFile(path)).toEqual(new Map())
})
