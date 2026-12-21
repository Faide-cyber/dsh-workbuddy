import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WorkBuddyAccountStore } from '../src/auth.ts'

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length > 0) {
    const path = cleanup.pop()
    // The store persists limits fire-and-forget, so a write may still land as
    // the test tears its scratch directory down.
    if (path !== undefined) await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

const credential = (uid: string, token: string) => ({
  accessToken: token, refreshToken: '', expiresAtMs: Date.now() + 3_600_000,
  domain: 'www.codebuddy.cn', uid, source: 'dsh' as const,
})

async function storeIn(dir: string): Promise<WorkBuddyAccountStore> {
  const store = new WorkBuddyAccountStore({
    region: 'cn',
    ownPath: join(dir, 'cn-auth.json'),
    desktopPath: join(dir, 'no-desktop-auth.json'),
    refresh: async value => ({ accessToken: value.accessToken, expiresInSec: 3600 }),
  })
  return store
}

it('hands over only to a whitelisted account that is not itself out', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-switch-'))
  cleanup.push(dir)
  const store = await storeIn(dir)
  const first = await store.importCredential(credential('one', 'token-one'))
  const second = await store.importCredential(credential('two', 'token-two'))
  const third = await store.importCredential(credential('three', 'token-three'))
  const ids = (await store.accounts()).map(account => account.id)
  const [one, two, three] = ids
  expect([first.uid, second.uid, third.uid]).toEqual(['one', 'two', 'three'])

  // Each import selects its account; put the selection back on the one that is
  // actually out, so the whitelist is what decides the candidate.
  await store.select(one!)
  expect(await store.findBackupFor('m1', 1_000)).toBeUndefined()

  // Whitelisted, but that account is itself out of this model until later.
  await store.setBackup(two!, true)
  store.observeLimit(second, 'm1', { kind: 'daily_model', observedAt: 1, resetAt: 50_000 })
  expect(await store.findBackupFor('m1', 1_000)).toBeUndefined()
  // Once its reset has passed it counts as available again.
  expect(await store.findBackupFor('m1', 60_000)).toBe(two)

  // A second whitelist entry that is not limited wins over the exhausted one.
  await store.setBackup(three!, true)
  expect(await store.findBackupFor('m1', 1_000)).toBe(three)

  // A limit without any reset time stays in force: it is never assumed clear.
  store.observeLimit(third, 'm1', { kind: 'daily_model', observedAt: 1 })
  expect(await store.findBackupFor('m1', 10_000)).toBeUndefined()
  expect(await store.isLimited(one!, 'm1', 10_000)).toBe(false)
})

it('treats busy models and exhausted credits as switchable, and skips an account out of credits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-switch-'))
  cleanup.push(dir)
  const store = await storeIn(dir)
  const first = await store.importCredential(credential('a', 'token-a'))
  const second = await store.importCredential(credential('b', 'token-b'))
  const third = await store.importCredential(credential('c', 'token-c'))
  const fourth = await store.importCredential(credential('d', 'token-d'))
  const [a, b, c, d] = (await store.accounts()).map(account => account.id)
  await store.select(a!)
  for (const id of [b!, c!, d!]) await store.setBackup(id, true)

  // First whitelisted account wins while it is healthy.
  expect(await store.findBackupFor('m1', 1_000, 'model_busy')).toBe(b)

  // A busy b is skipped; c is next.
  store.observeLimit(second, 'm1', { kind: 'model_busy', observedAt: 1, resetAt: 30_000 })
  expect(await store.findBackupFor('m1', 1_000, 'model_busy')).toBe(c)

  // Once c is busy too, d takes over.
  store.observeLimit(third, 'm1', { kind: 'model_busy', observedAt: 1, resetAt: 40_000 })
  expect(await store.findBackupFor('m1', 1_000, 'model_busy')).toBe(d)

  // Credits are account-wide: d ran out on a different model, so it is skipped.
  store.observeLimit(fourth, 'm9', { kind: 'credits_exhausted', observedAt: 1 })
  expect(await store.findBackupFor('m1', 1_000, 'credits_exhausted')).toBeUndefined()

  // After b's busy window passes it is available again.
  expect(await store.findBackupFor('m1', 35_000, 'model_busy')).toBe(b)
})

it('persists the whitelist across a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-switch-'))
  cleanup.push(dir)
  const store = await storeIn(dir)
  await store.importCredential(credential('a', 'token-a'))
  await store.importCredential(credential('b', 'token-b'))
  const ids = (await store.accounts()).map(account => account.id)
  await store.setBackup(ids[1]!, true)
  // A fresh store (as after a DSH restart) must still see the whitelist.
  const restarted = await storeIn(dir)
  expect((await restarted.accounts()).find(account => account.id === ids[1])?.backup).toBe(true)
  expect((await restarted.accounts()).find(account => account.id === ids[0])?.backup).toBe(false)
})
