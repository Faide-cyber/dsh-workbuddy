import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WorkBuddyAccountStore } from '../src/auth.ts'

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length > 0) {
    const path = cleanup.pop()
    if (path !== undefined) await rm(path, { recursive: true, force: true })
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
