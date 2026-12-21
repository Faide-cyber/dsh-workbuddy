import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { WorkBuddyAccountStore } from '../src/auth.ts'
import { localDayKey, recordDailyCredit } from '../src/daily-credits.ts'
import { readLimitFacts } from '../src/upstream.ts'

const cleanup: string[] = []
afterEach(async () => {
  while (cleanup.length > 0) {
    const path = cleanup.pop()
    if (path !== undefined) await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  }
})

const credential = (uid: string, token: string) => ({
  accessToken: token, refreshToken: '', expiresAtMs: Date.now() + 3_600_000,
  domain: 'www.codebuddy.cn', uid, source: 'dsh' as const,
})

async function storeIn(dir: string): Promise<WorkBuddyAccountStore> {
  return new WorkBuddyAccountStore({
    region: 'cn',
    ownPath: join(dir, 'cn-auth.json'),
    desktopPath: join(dir, 'no-desktop-auth.json'),
    refresh: async value => ({ accessToken: value.accessToken, expiresInSec: 3600 }),
  })
}

it('raises the daily denominator only when spendable credits exceed it, and resets on a new day', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-daily-'))
  cleanup.push(dir)
  const store = await storeIn(dir)
  const cred = await store.importCredential(credential('u', 't'))
  const accountId = (await store.accounts())[0]!.id
  let balance = 1000
  const fetchCredits = async () => ({ total: balance, accounts: [{ packageName: 'p', remain: balance, size: 0, capacityType: 4 }] })
  await store.refreshCreditSnapshots(fetchCredits, 60_000, 60_000, { force: true })
  expect((await store.composerQuota('m1')).todayHighest).toBe(1000)

  // Spending lowers the numerator, never the denominator.
  balance = 700
  await store.refreshCreditSnapshots(fetchCredits, 60_000, 60_000, { force: true })
  const afterSpend = await store.composerQuota('m1')
  expect(afterSpend.todayHighest).toBe(1000)
  expect(afterSpend.credits?.total).toBe(700)

  // A check-in raising the total lifts the denominator too.
  balance = 1200
  await store.refreshCreditSnapshots(fetchCredits, 60_000, 60_000, { force: true })
  expect((await store.composerQuota('m1')).todayHighest).toBe(1200)

  // A fresh day starts from the new observed total.
  const marks = new Map<string, { day: string; highest: number; at: number; sinceObservation: boolean }>()
  const today = Date.parse('2026-12-21T12:00:00+08:00')
  const tomorrow = Date.parse('2026-12-22T12:00:00+08:00')
  expect(recordDailyCredit(marks, accountId, 1200, today)).toBe(true)
  expect(recordDailyCredit(marks, accountId, 500, tomorrow)).toBe(true)
  expect(localDayKey(tomorrow)).not.toBe(localDayKey(today))
  expect(marks.get(accountId)?.highest).toBe(500)
})

it('clears a credits-exhausted mark when the balance recovers or the user picks the account', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-daily-'))
  cleanup.push(dir)
  const store = await storeIn(dir)
  const first = await store.importCredential(credential('a', 'ta'))
  const second = await store.importCredential(credential('b', 'tb'))
  const ids = (await store.accounts()).map(account => account.id)
  await store.select(ids[0]!)
  store.observeLimit(first, 'm1', { kind: 'credits_exhausted', observedAt: 1, code: 14018 })
  expect(await store.isLimited(ids[0]!, 'm1', 2)).toBe(true)

  // Picking the account by hand says "use it"; the exhausted mark goes.
  await store.select(ids[0]!)
  expect(await store.isLimited(ids[0]!, 'm1', 2)).toBe(false)

  // A positive balance read also ends the mark for every model.
  store.observeLimit(first, 'm1', { kind: 'credits_exhausted', observedAt: 1, code: 14018 })
  let balance = 0
  await store.refreshCreditSnapshots(async () => ({ total: balance, accounts: [{ packageName: 'p', remain: balance, size: 500, capacityType: 4 }] }), 60_000, 60_000, { force: true })
  expect(await store.isLimited(ids[0]!, 'm1', 2)).toBe(true)
  balance = 50
  await store.refreshCreditSnapshots(async () => ({ total: balance, accounts: [{ packageName: 'p', remain: balance, size: 500, capacityType: 4 }] }), 60_000, 60_000, { force: true })
  expect(await store.isLimited(ids[0]!, 'm1', 2)).toBe(false)
  expect(second.uid).toBe('b')
})

it('defaults a busy model to a 30-second reset when the body omits retry_after', () => {
  const facts = readLimitFacts('{"code":14003,"msg":"too many requests"}')
  expect(facts?.kind).toBe('model_busy')
  expect(facts?.resetAt).toBeGreaterThan(Date.now() + 29_000)
  expect(facts?.resetAt).toBeLessThan(Date.now() + 31_000)
})
