/**
 * Account import: the parser and the store write.
 *
 * The load-bearing cases are the ones a captured file actually hits: an export
 * uses snake_case while the store uses camelCase, one row is two JWTs so the
 * body is far larger than a switch, and importing the same file twice must not
 * produce two rows with one identity.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkBuddyAccountStore } from '../src/auth.ts'
import { readAccountsDocument } from '../src/import-accounts.ts'

const cleanup: string[] = []

afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
})

/** Build a JWT with the given payload; the signature is never inspected. */
function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.signature`
}

/** A captured row in the shape an export actually uses. */
function exportedRow(uid: string, phone: string, options: { expired?: boolean } = {}): Record<string, unknown> {
  const expSeconds = Math.floor((options.expired === true ? Date.now() - 60_000 : Date.now() + 3_600_000) / 1000)
  return {
    uid,
    access_token: jwt({ sub: uid, exp: expSeconds, preferred_username: phone }),
    refresh_token: jwt({ sub: uid, exp: expSeconds + 86_400, typ: 'Offline' }),
    email: phone,
  }
}

describe('readAccountsDocument', () => {
  it('reads the snake_case export a captured sign-in produces', () => {
    const document = JSON.stringify([exportedRow('uid-a', '13800000001')])
    const result = readAccountsDocument(document, 'cn')
    expect(result.rejected).toEqual([])
    expect(result.accounts).toHaveLength(1)
    const credential = result.accounts[0]!.credential
    expect(credential.uid).toBe('uid-a')
    expect(credential.nickname).toBe('13800000001')
    expect(credential.domain).toBe('www.codebuddy.cn')
    expect(credential.source).toBe('dsh')
    // The expiry comes off the token itself when the row does not carry one.
    expect(credential.expiresAtMs).toBeGreaterThan(Date.now())
    expect(credential.refreshExpiresAtMs).toBeGreaterThan(credential.expiresAtMs)
  })

  it('reads the plugin\'s own account document', () => {
    const document = JSON.stringify({
      version: 1,
      selectedAccountId: 'cn-x',
      accounts: [
        { id: 'cn-x', credential: { accessToken: jwt({ sub: 'uid-own', exp: Math.floor(Date.now() / 1000) + 3600 }), refreshToken: '', expiresAtMs: Date.now() + 3_600_000, domain: 'www.codebuddy.cn', uid: 'uid-own', source: 'dsh' } },
      ],
    })
    const result = readAccountsDocument(document, 'cn')
    expect(result.accounts).toHaveLength(1)
    expect(result.accounts[0]!.credential.uid).toBe('uid-own')
  })

  it('refuses a row whose uid disagrees with its own token', () => {
    const row = exportedRow('uid-real', '13800000002')
    row['uid'] = 'uid-someone-else'
    const result = readAccountsDocument(JSON.stringify([row]), 'cn')
    expect(result.accounts).toEqual([])
    expect(result.rejected[0]?.reason).toContain('does not match')
  })

  it('refuses an already-expired access token', () => {
    const result = readAccountsDocument(JSON.stringify([exportedRow('uid-old', '13800000003', { expired: true })]), 'cn')
    expect(result.accounts).toEqual([])
    expect(result.rejected[0]?.reason).toContain('expired')
  })

  it('drops a duplicate identity inside one document', () => {
    const document = JSON.stringify([exportedRow('uid-dup', '13800000004'), exportedRow('uid-dup', '13800000005')])
    const result = readAccountsDocument(document, 'cn')
    expect(result.accounts).toHaveLength(1)
    expect(result.rejected[0]?.reason).toContain('duplicate')
  })

  it('reports a document with nothing to import', () => {
    expect(readAccountsDocument('not json', 'cn').rejected[0]?.reason).toBe('not valid JSON')
    expect(readAccountsDocument('{"hello":1}', 'cn').rejected[0]?.reason).toBe('no account rows found')
  })

  it('reads a captured desktop profile with account and auth sections', () => {
    const expSeconds = Math.floor(Date.now() / 1000) + 3_600
    const document = JSON.stringify({
      account: { uid: 'uid-desktop', nickname: '+8613000000001', type: 'personal', phoneNumber: '+8613000000001' },
      auth: {
        accessToken: jwt({ sub: 'uid-desktop', exp: expSeconds, preferred_username: '13000000001' }),
        refreshToken: jwt({ sub: 'uid-desktop', exp: expSeconds + 86_400, typ: 'Offline' }),
        domain: 'www.workbuddy.cn',
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 86_400_000,
      },
    })
    const result = readAccountsDocument(document, 'cn')
    expect(result.rejected).toEqual([])
    expect(result.accounts).toHaveLength(1)
    const credential = result.accounts[0]!.credential
    expect(credential.uid).toBe('uid-desktop')
    expect(credential.nickname).toBe('+8613000000001')
    expect(credential.edition).toBe('personal')
    expect(credential.domain).toBe('www.codebuddy.cn')
    expect(credential.expiresAtMs).toBeGreaterThan(Date.now())
    expect(credential.refreshExpiresAtMs).toBeGreaterThan(credential.expiresAtMs)
    expect(credential.accessToken).toContain('.')
    expect(credential.refreshToken).toContain('.')
  })
})

describe('WorkBuddyAccountStore.importCredentials', () => {
  function store(dir: string): WorkBuddyAccountStore {
    return new WorkBuddyAccountStore({
      region: 'cn',
      ownPath: join(dir, 'cn-auth.json'),
      refresh: async credential => ({ accessToken: credential.accessToken, expiresInSec: 3600 }),
    })
  }

  it('writes every row in one pass and keeps the active account', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-import-'))
    cleanup.push(dir)
    const accountStore = store(dir)
    await accountStore.importCredential({ accessToken: 'token-active', refreshToken: '', expiresAtMs: Date.now() + 3_600_000, domain: '', uid: 'uid-active', source: 'dsh' })
    const activeId = (await accountStore.current())?.uid

    const parsed = readAccountsDocument(JSON.stringify([
      exportedRow('uid-imp-1', '13900000001'),
      exportedRow('uid-imp-2', '13900000002'),
    ]), 'cn')
    const written = await accountStore.importCredentials(parsed.accounts.map(account => account.credential))

    expect(written.added).toHaveLength(2)
    expect(written.updated).toEqual([])
    expect(await accountStore.accounts()).toHaveLength(3)
    // The import must not take the selection away from the account in use.
    expect((await accountStore.current())?.uid).toBe(activeId)
  })

  it('is idempotent and refreshes tokens in place', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-import-'))
    cleanup.push(dir)
    const accountStore = store(dir)
    const row = exportedRow('uid-repeat', '13900000003')
    const first = readAccountsDocument(JSON.stringify([row]), 'cn')
    await accountStore.importCredentials(first.accounts.map(account => account.credential))

    const second = readAccountsDocument(JSON.stringify([{ ...row, access_token: jwt({ sub: 'uid-repeat', exp: Math.floor(Date.now() / 1000) + 7200 }) }]), 'cn')
    const written = await accountStore.importCredentials(second.accounts.map(account => account.credential))

    expect(written.added).toEqual([])
    expect(written.updated).toHaveLength(1)
    const accounts = await accountStore.accounts()
    expect(accounts).toHaveLength(1)
    expect(accounts[0]?.expiresAtMs).toBeGreaterThan(first.accounts[0]!.credential.expiresAtMs)
  })

  it('persists what it wrote so a fresh store reads it back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-workbuddy-import-'))
    cleanup.push(dir)
    const accountStore = store(dir)
    const parsed = readAccountsDocument(JSON.stringify([exportedRow('uid-persist', '13900000004')]), 'cn')
    await accountStore.importCredentials(parsed.accounts.map(account => account.credential))

    const document = JSON.parse(await readFile(join(dir, 'cn-auth.json.accounts.json'), 'utf8')) as { accounts: { id: string }[] }
    expect(document.accounts).toHaveLength(1)
    const restored = store(dir)
    expect((await restored.accounts()).map(account => account.region)).toEqual(['cn'])
  })
})
