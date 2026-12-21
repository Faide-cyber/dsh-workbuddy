/**
 * Per-account, per-model limit observations on disk.
 *
 * The observation itself is produced by a real refusal, so it is worth keeping
 * across restarts: "which models is this account out of today" is exactly the
 * question a user asks after restarting, and an in-memory map answers "none"
 * for every account. The file carries no token — only account ids, model ids,
 * the refusal kind, and when it lifts.
 *
 * @module dsh-workbuddy/limit-store
 */

import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { WorkBuddyLimitKind, WorkBuddyLimitObservation } from './status-paths.ts'

/** Bumped whenever the document shape changes; a mismatch reads as absent. */
const LIMIT_SCHEMA = 1

/** At most this many models per account; the oldest observation is dropped. */
export const LIMIT_MODELS_PER_ACCOUNT = 64

/** `kind` values the file may carry; anything else is a foreign document. */
const KINDS: readonly WorkBuddyLimitKind[] = ['daily_model', 'model_busy', 'cycle_quota', 'credits_exhausted', 'unknown']

/** One account's recorded limits, keyed by model id. */
export type AccountLimits = Map<string, WorkBuddyLimitObservation>

function isObservation(value: unknown): value is WorkBuddyLimitObservation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  if (!KINDS.includes(row['kind'] as WorkBuddyLimitKind)) return false
  if (typeof row['observedAt'] !== 'number' || !Number.isFinite(row['observedAt'])) return false
  if (row['resetAt'] !== undefined && (typeof row['resetAt'] !== 'number' || !Number.isFinite(row['resetAt']))) return false
  if (row['code'] !== undefined && typeof row['code'] !== 'number') return false
  return true
}

/**
 * Read one region's limits.
 *
 * A missing, unreadable, foreign-schema, or damaged file reads as "nothing
 * recorded": a cache is never worth failing a start over.
 */
export async function readLimitFile(path: string): Promise<Map<string, AccountLimits>> {
  const accounts = new Map<string, AccountLimits>()
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch {
    return accounts
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return accounts
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return accounts
  const wrapped = parsed as Record<string, unknown>
  if (wrapped['schema'] !== LIMIT_SCHEMA) return accounts
  const rows = wrapped['accounts']
  if (typeof rows !== 'object' || rows === null || Array.isArray(rows)) return accounts
  for (const [accountId, models] of Object.entries(rows as Record<string, unknown>)) {
    if (typeof models !== 'object' || models === null || Array.isArray(models)) continue
    const kept: AccountLimits = new Map()
    for (const [model, observation] of Object.entries(models as Record<string, unknown>)) {
      // A bad row drops only itself, not the account it belongs to.
      if (model !== '' && isObservation(observation)) kept.set(model, observation)
    }
    if (kept.size > 0) accounts.set(accountId, kept)
  }
  return accounts
}

/**
 * Write one region's limits atomically under the file's own lock.
 *
 * The lock is this file's, never the credential file's: a token refresh must
 * not queue behind a limit write.
 */
export async function writeLimitFile(path: string, accounts: ReadonlyMap<string, AccountLimits>): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const rows: Record<string, Record<string, WorkBuddyLimitObservation>> = {}
  for (const [accountId, models] of accounts) {
    if (models.size === 0) continue
    rows[accountId] = Object.fromEntries(models)
  }
  const document = `${JSON.stringify({ schema: LIMIT_SCHEMA, accounts: rows }, null, 2)}\n`
  await withFileLock(path, async () => {
    await writeFileAtomic(path, document, { mode: 0o600, dirMode: 0o700 })
  })
}

/** Record one observation, dropping the oldest model past the per-account cap. */
export function recordLimit(
  accounts: Map<string, AccountLimits>,
  accountId: string,
  model: string,
  observation: WorkBuddyLimitObservation,
): void {
  const models = accounts.get(accountId) ?? new Map<string, WorkBuddyLimitObservation>()
  models.delete(model)
  if (models.size >= LIMIT_MODELS_PER_ACCOUNT) models.delete(models.keys().next().value!)
  models.set(model, observation)
  accounts.set(accountId, models)
}

/** Remove one account's limits, or every account's when no id is given. */
export function forgetLimits(accounts: Map<string, AccountLimits>, accountId?: string): void {
  if (accountId === undefined) accounts.clear()
  else accounts.delete(accountId)
}

/** Delete the file itself; used by the factory reset. */
export async function removeLimitFile(path: string): Promise<void> {
  await rm(path, { force: true })
  await rm(`${path}.lock`, { force: true })
}
