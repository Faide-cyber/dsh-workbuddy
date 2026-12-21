import { afterEach, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient, readLimitFacts } from '../src/upstream.ts'

/**
 * Every body below is a verbatim upstream refusal from the recorded session
 * history (2026-10-10 → 2026-12-08), so the classification is pinned to what
 * the gateway actually sends rather than to a hand-written approximation.
 */
const BODIES = {
  dailyModelCn: '{"code":6004,"msg":"您的使用量已超出频率限制，将在 2026-12-09 11:19:29 UTC+8 重置，您也可以切换其他模型继续使用。","requestId":"41375d2e-9fc8-42b4-9298-fd108f3a1890","resetAt":1796786369,"extra":{"resetAt":1796786369}}',
  dailyModelCnNoField: '{"code":6004,"msg":"您的使用量已超出频率限制，将在 2026-10-11 02:43:49 UTC+8 重置，您也可以切换其他模型继续使用。","requestId":"1401001e-5a65-487c-befc-b4f2fd86a49b"}',
  dailyModelEn: '{"code":6004,"msg":"usage exceeds frequency limit, but don\'t worry, your usage will reset at 2026-12-06 11:46:44 UTC+8, alternatively, you can switch to the other models to continue using it.","requestId":"3f9d87be-98c2-42e5-b745-cd12961d84dd","resetAt":1796528804}',
  modelBusy: '{"code":14003,"msg":"too many requests","requestId":"4b19d7b3-3824-4a62-bdec-05d249e50407","retry_policy":{"retry":true,"retry_after":30},"displayMsg":{"en":"Model busy. Please switch models or retry later"}}',
  cycleQuota: '{"error":{"data":{"code":14012,"msg":"个人额度已耗尽（已用 2001.07/2000，周期 2026-11-01 至 2026-11-30），将于周期结束后自动重置。如需调整，请联系企业管理员。","requestId":"3a04e28b-2e8c-462d-b856-50ce389b1283","quotaExceed":{"subject":"member","consumed":2001.07,"limit":2000,"cycleStart":"2026-11-01","cycleEnd":"2026-11-30"}}}}',
  cycleQuotaOld: '{"error":{"data":{"code":14012,"msg":"个人额度已耗尽（已用 2000.1/2000，周期 2026-10-01 至 2026-10-31），将于周期结束后自动重置。如需调整，请联系企业管理员。","requestId":"a9f38ed7-998d-4776-9963-716dfbc9e0f0"}}}',
  creditsEn: '{"error":{"data":{"code":14018,"msg":"Credits exhausted. Please visit the link below to purchase add-on packs and get more credits: https://www.codebuddy.ai/profile/usage ","requestId":"e254e0d1-e484-4184-bee8-865d7e87a435"}}}',
  creditsCn: '{"error":{"data":{"code":14018,"msg":"额度已用尽，请访问以下链接，购买加量包以获取更多额度：https://www.codebuddy.cn/profile/usage ","requestId":"0e3399cf-fbd2-49e9-b951-587bf1340d45"}}}',
} as const

const CREDENTIAL = {
  source: 'dsh' as const, accessToken: 'fake', refreshToken: '', uid: 'fake',
  domain: 'www.codebuddy.cn', expiresAtMs: Date.now() + 60_000,
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('classifies each real refusal by its business code, not its language', () => {
  expect(readLimitFacts(BODIES.dailyModelCn)).toMatchObject({ kind: 'daily_model', code: 6004 })
  expect(readLimitFacts(BODIES.dailyModelEn)).toMatchObject({ kind: 'daily_model', code: 6004 })
  expect(readLimitFacts(BODIES.modelBusy)).toMatchObject({ kind: 'model_busy', code: 14003 })
  expect(readLimitFacts(BODIES.cycleQuota)).toMatchObject({ kind: 'cycle_quota', code: 14012 })
  expect(readLimitFacts(BODIES.cycleQuotaOld)).toMatchObject({ kind: 'cycle_quota', code: 14012 })
  expect(readLimitFacts(BODIES.creditsEn)).toMatchObject({ kind: 'credits_exhausted', code: 14018 })
  expect(readLimitFacts(BODIES.creditsCn)).toMatchObject({ kind: 'credits_exhausted', code: 14018 })
})

it('reads the daily reset from resetAt, and from the prose when the field is absent', () => {
  expect(readLimitFacts(BODIES.dailyModelCn)?.resetAt).toBe(1796786369 * 1000)
  expect(readLimitFacts(BODIES.dailyModelEn)?.resetAt).toBe(1796528804 * 1000)
  // `2026-10-11 02:43:49 UTC+8` with no structured field.
  expect(readLimitFacts(BODIES.dailyModelCnNoField)?.resetAt).toBe(Date.parse('2026-10-11T02:43:49+08:00'))
})

it('reads the cycle end as the reset for a period quota', () => {
  expect(readLimitFacts(BODIES.cycleQuota)?.resetAt).toBe(Date.parse('2026-11-30T00:00:00+08:00'))
  expect(readLimitFacts(BODIES.cycleQuotaOld)?.resetAt).toBe(Date.parse('2026-10-31T00:00:00+08:00'))
})

it('names no reset for exhausted credits, and nothing at all for a non-JSON body', () => {
  expect(readLimitFacts(BODIES.creditsEn)?.resetAt).toBeUndefined()
  expect(readLimitFacts('rate limited')).toBeUndefined()
})

it('routes exhausted credits and period quota away from the model-limit class', async () => {
  for (const [body, kind] of [[BODIES.creditsEn, 'hard_credit'], [BODIES.cycleQuota, 'hard_credit'], [BODIES.dailyModelCn, 'soft_rate']] as const) {
    vi.stubGlobal('fetch', async () => new Response(body, { status: 429 }))
    const result = await new WorkBuddyUpstreamClient().chatStream(CREDENTIAL, '{}')
    expect(result).toMatchObject({ ok: false, status: 429, kind })
  }
})

it('forwards a far-away daily reset as the retry delay', async () => {
  vi.stubGlobal('fetch', async () => new Response(BODIES.dailyModelCn, { status: 429 }))
  const result = await new WorkBuddyUpstreamClient().chatStream(CREDENTIAL, '{}')
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.retryAt).toBe(1796786369 * 1000)
  expect(result.limit).toMatchObject({ kind: 'daily_model' })
})

it('falls back to the Retry-After header when the body names no code', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  vi.stubGlobal('fetch', async () => new Response('rate limited', { status: 429, headers: { 'Retry-After': '30' } }))
  const result = await new WorkBuddyUpstreamClient().chatStream(CREDENTIAL, '{}')
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.retryAt).toBe(1_800_000_030_000)
  expect(result.limit).toEqual({ kind: 'unknown' })
})
