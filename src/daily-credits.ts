/**
 * Per-account, per-local-day credit high-water marks.
 *
 * The composer progress bar needs a denominator that does not shrink when the
 * user spends credits. "Today's highest observed total" is that denominator:
 * the numerator (live total) falls as credits are spent, while the denominator
 * only grows when a check-in or purchase raises the total. A new local day
 * resets the mark.
 *
 * The file sits beside the account file, carries no token — only account ids,
 * a local `YYYY-MM-DD` day, and the highest observed total.
 *
 * @module dsh-workbuddy/daily-credits
 */

import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

/** Bumped whenever the document shape changes; a mismatch reads as absent. */
const DAILY_CREDITS_SCHEMA = 1

/** One account's high-water mark for one local day. */
export interface DailyCreditHigh {
  /** Local calendar day, `YYYY-MM-DD`. */
  day: string
  /** Highest spendable credit total observed on that day. */
  highest: number
  /** When the highest figure was observed (epoch ms). */
  at: number
  /** True when the day's first observation came well after midnight, so the mark is not the whole day's total. */
  sinceObservation: boolean
}

/** Local calendar day in the machine's own timezone, `YYYY-MM-DD`. */
export function localDayKey(now: number): string {
  const date = new Date(now)
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function isHigh(value: unknown): value is DailyCreditHigh {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  if (typeof row['day'] !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(row['day'])) return false
  if (typeof row['highest'] !== 'number' || !Number.isFinite(row['highest']) || row['highest'] < 0) return false
  if (typeof row['at'] !== 'number' || !Number.isFinite(row['at'])) return false
  if (row['sinceObservation'] !== undefined && typeof row['sinceObservation'] !== 'boolean') return false
  return true
}

/**
 * Read one region's daily marks.
 *
 * A missing, unreadable, foreign-schema, or damaged file reads as "nothing
 * recorded": a display hint is never worth failing a start over.
 */
export async function readDailyCreditFile(path: string): Promise<Map<string, DailyCreditHigh>> {
  const marks = new Map<string, DailyCreditHigh>()
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch {
    return marks
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return marks
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return marks
  const wrapped = parsed as Record<string, unknown>
  if (wrapped['schema'] !== DAILY_CREDITS_SCHEMA) return marks
  const rows = wrapped['accounts']
  if (typeof rows !== 'object' || rows === null || Array.isArray(rows)) return marks
  for (const [accountId, mark] of Object.entries(rows as Record<string, unknown>)) {
    // A bad row drops only itself. Older rows without the flag count as whole-day marks.
    if (accountId !== '' && isHigh(mark)) marks.set(accountId, { ...mark, sinceObservation: mark.sinceObservation === true })
  }
  return marks
}

/** Write one region's daily marks atomically under the file's own lock. */
export async function writeDailyCreditFile(path: string, marks: ReadonlyMap<string, DailyCreditHigh>): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const rows: Record<string, DailyCreditHigh> = {}
  for (const [accountId, mark] of marks) rows[accountId] = mark
  const document = `${JSON.stringify({ schema: DAILY_CREDITS_SCHEMA, accounts: rows }, null, 2)}\n`
  await withFileLock(path, async () => {
    await writeFileAtomic(path, document, { mode: 0o600, dirMode: 0o700 })
  })
}

/**
 * Fold one observed total into the map.
 *
 * A same-day total above the mark raises the denominator. A new day replaces
 * the mark. A smaller total leaves the mark alone: spending credits must not
 * shrink the denominator, or the bar would always read full.
 */
export function recordDailyCredit(
  marks: Map<string, DailyCreditHigh>,
  accountId: string,
  total: number,
  now: number,
): boolean {
  if (!Number.isFinite(total) || total < 0) return false
  const day = localDayKey(now)
  const previous = marks.get(accountId)
  if (previous !== undefined && previous.day === day && total <= previous.highest) return false
  // A day whose first sample arrives more than half an hour after midnight did
  // not see the true morning peak; the flag keeps the UI honest ("自观测起").
  const startOfDay = new Date(now)
  startOfDay.setHours(0, 0, 0, 0)
  const sinceObservation = previous !== undefined && previous.day === day
    ? previous.sinceObservation
    : now - startOfDay.getTime() > 30 * 60 * 1000
  marks.set(accountId, { day, highest: total, at: now, sinceObservation })
  return true
}

/** Remove one account's mark, or every mark when no id is given. */
export function forgetDailyCredits(marks: Map<string, DailyCreditHigh>, accountId?: string): void {
  if (accountId === undefined) marks.clear()
  else marks.delete(accountId)
}

/** Delete the file itself; used by logout and factory reset. */
export async function removeDailyCreditFile(path: string): Promise<void> {
  await rm(path, { force: true })
  await rm(`${path}.lock`, { force: true })
}
