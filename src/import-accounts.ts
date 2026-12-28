/**
 * Import credentials pasted or picked from a JSON document.
 *
 * The shapes this accepts are the ones a user actually has on disk when a
 * sign-in was captured elsewhere:
 *
 * 1. The plugin's own account document (`{ version, accounts: [...] }`) — the
 *    file this plugin already writes.
 * 2. A bare array (or single object) of `{ uid, access_token, refresh_token,
 *    email }` rows, which is what a captured sign-in export looks like.
 * 3. A single row carrying either snake_case or camelCase token fields.
 * 4. The desktop app's captured profile: `{ account: { uid, phoneNumber, type },
 *    auth: { accessToken, refreshToken, expiresAt, refreshExpiresAt, domain } }`.
 *
 * Everything here is pure: no filesystem, no network, no store. The caller
 * decides what to persist, so a malformed document costs nothing.
 *
 * @module dsh-workbuddy/import-accounts
 */

import type { WorkBuddyCredential } from './auth.ts'
import type { WorkBuddyRegion } from './upstream.ts'

/** One parsed row, with the fields the store needs and a label for the card. */
export interface ImportedWorkBuddyAccount {
  credential: WorkBuddyCredential
  /** Human label for the confirmation list: nickname, phone, or the uid. */
  label: string
}

/** Outcome of reading a document; `rejected` explains per-row refusals. */
export interface ImportAccountsResult {
  accounts: ImportedWorkBuddyAccount[]
  /** Rows skipped, with the reason, so the card can report rather than guess. */
  rejected: { index: number; reason: string }[]
}

/** Decode a JWT payload without verifying it; identity and expiry claims only. */
function jwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  if (parts.length < 2 || parts[1] === undefined || parts[1] === '') return undefined
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function epochMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  // A seconds-precision claim is an order of magnitude smaller than milliseconds;
  // 1e11 ms is 1973, so anything below it is a seconds timestamp.
  return value < 1e11 ? Math.round(value * 1000) : Math.round(value)
}

/** Pull one row's raw fields, tolerating both spellings and both nestings. */
interface RawRow {
  accessToken?: string | undefined
  refreshToken?: string | undefined
  uid?: string | undefined
  nickname?: string | undefined
  edition?: string | undefined
  expiresAtMs?: number | undefined
  refreshExpiresAtMs?: number | undefined
}

/** A nested object field, or undefined when the value is not a plain object. */
function objectField(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function rawRow(value: unknown): RawRow | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  // The plugin's own stored shape nests the credential under `credential`; a
  // captured desktop profile splits the same facts across `account` (identity)
  // and `auth` (tokens, expiry, domain). Both flatten into one field bag, the
  // token holder nested deeper so it still wins on a name collision.
  const credential = objectField(row['credential'])
  const account = objectField(row['account'])
  const auth = objectField(row['auth'])
  const merged: Record<string, unknown> = {
    ...(account === undefined ? {} : account),
    ...row,
    ...(credential === undefined ? {} : credential),
    ...(auth === undefined ? {} : auth),
  }
  // `phoneNumber` and account `type` live only on the desktop profile.
  const nickname = text(merged['nickname']) ?? text(merged['name']) ?? text(merged['email'])
    ?? text(merged['preferred_username']) ?? text(merged['phone']) ?? text(merged['phoneNumber'])
  const rawEdition = text(merged['edition']) ?? text(merged['accountType']) ?? text(merged['type'])
  return {
    accessToken: text(merged['accessToken']) ?? text(merged['access_token']) ?? text(merged['access']),
    refreshToken: text(merged['refreshToken']) ?? text(merged['refresh_token']) ?? text(merged['refresh']),
    uid: text(merged['uid']) ?? text(merged['userId']) ?? text(merged['sub']),
    nickname,
    edition: rawEdition,
    expiresAtMs: epochMs(merged['expiresAtMs']) ?? epochMs(merged['expiresAt']) ?? epochMs(merged['accessTokenExpiresAt']),
    refreshExpiresAtMs: epochMs(merged['refreshExpiresAtMs']) ?? epochMs(merged['refreshExpiresAt']),
  }
}

/**
 * Normalize the edition spelling the upstream uses to the store's vocabulary.
 *
 * Only the two values the plugin knows are kept; anything else is dropped so
 * the credential keeps whatever the store already had.
 */
function editionOf(value: string | undefined): 'personal' | 'education' | undefined {
  if (value === undefined) return undefined
  const lowered = value.toLowerCase()
  if (lowered === 'personal' || lowered === 'individual') return 'personal'
  if (lowered === 'education' || lowered === 'edu') return 'education'
  return undefined
}

/** Turn one raw row into a credential, or explain why it cannot be one. */
function credentialOf(row: RawRow, region: WorkBuddyRegion): ImportedWorkBuddyAccount | string {
  const accessToken = row.accessToken
  if (accessToken === undefined) return 'no access token'
  const payload = jwtPayload(accessToken) ?? {}
  // A token whose own payload disagrees with the row is a mismatched pair; the
  // uid we key accounts by would then point at the wrong person.
  const tokenUid = text(payload['sub']) ?? text(payload['userId']) ?? text(payload['uid'])
  const uid = row.uid ?? tokenUid
  if (uid === undefined) return 'no account id'
  if (row.uid !== undefined && tokenUid !== undefined && row.uid !== tokenUid) {
    return 'uid does not match the access token'
  }
  const accessExpiry = epochMs(payload['exp'])
  // The access token is the only thing a request needs, so an already-expired
  // one is worth refusing here rather than at the first chat call.
  if (accessExpiry !== undefined && accessExpiry <= Date.now()) return 'access token already expired'

  const refreshToken = row.refreshToken ?? ''
  const refreshPayload = refreshToken === '' ? {} : jwtPayload(refreshToken) ?? {}
  const refreshExpiry = row.refreshExpiresAtMs ?? epochMs(refreshPayload['exp'])

  const nickname = row.nickname
  const edition = editionOf(row.edition)
  return {
    label: nickname ?? uid,
    credential: {
      accessToken,
      refreshToken,
      expiresAtMs: row.expiresAtMs ?? accessExpiry ?? 0,
      ...refreshExpiry === undefined ? {} : { refreshExpiresAtMs: refreshExpiry },
      domain: region === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn',
      uid,
      ...nickname === undefined ? {} : { nickname },
      ...edition === undefined ? {} : { edition },
      source: 'dsh',
    },
  }
}

/** Collect the rows out of whichever document shape the input uses. */
function rowsOf(document: unknown): unknown[] | undefined {
  if (Array.isArray(document)) return document
  if (typeof document !== 'object' || document === null) return undefined
  const wrapped = document as Record<string, unknown>
  if (Array.isArray(wrapped['accounts'])) return wrapped['accounts']
  // A single credential object (the legacy own-file shape) is one row.
  if ('credential' in wrapped) return [wrapped]
  if ('accessToken' in wrapped || 'access_token' in wrapped) return [wrapped]
  // A captured desktop profile keeps identity under `account` and tokens under
  // `auth`; the token holder is the marker that this is one importable profile.
  if (objectField(wrapped['account']) !== undefined && objectField(wrapped['auth']) !== undefined) return [wrapped]
  return undefined
}

/**
 * Read a document into credentials for one region.
 *
 * Rows are de-duplicated by uid: importing the same file twice, or a file that
 * already carries an account the store has, must not create two rows with one
 * identity. The store merges by account id anyway; dropping duplicates here
 * keeps the confirmation count honest.
 */
export function readAccountsDocument(text: string, region: WorkBuddyRegion): ImportAccountsResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { accounts: [], rejected: [{ index: 0, reason: 'not valid JSON' }] }
  }
  const rows = rowsOf(parsed)
  if (rows === undefined) {
    return { accounts: [], rejected: [{ index: 0, reason: 'no account rows found' }] }
  }
  const accounts: ImportedWorkBuddyAccount[] = []
  const rejected: { index: number; reason: string }[] = []
  const seen = new Set<string>()
  rows.forEach((value, index) => {
    const row = rawRow(value)
    if (row === undefined) {
      rejected.push({ index, reason: 'not an object' })
      return
    }
    const built = credentialOf(row, region)
    if (typeof built === 'string') {
      rejected.push({ index, reason: built })
      return
    }
    const id = built.credential.uid
    if (seen.has(id)) {
      rejected.push({ index, reason: 'duplicate account in this file' })
      return
    }
    seen.add(id)
    accounts.push(built)
  })
  return { accounts, rejected }
}
