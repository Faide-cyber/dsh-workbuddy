import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { spendableCreditPackages } from '../display.ts'
import { WORKBUDDY_STATUS_PATH, type WorkBuddyComposerQuota } from '../status-paths.ts'
import type { WorkBuddyPluginCardInjected } from './WorkBuddyPluginCard.tsx'

export interface ModelDirectory {
  subscribe(listener: () => void): () => void
  getSnapshot(): { current?: { provider: string; model: string } }
}

export function ComposerQuota({ directory, ...props }: {
  directory: ModelDirectory
  t: WorkBuddyPluginCardInjected['t']
  openSettings?: () => void
}) {
  const { current } = useSyncExternalStore(listener => directory.subscribe(listener), () => directory.getSnapshot())
  const region = current?.provider === 'workbuddy-cn' ? 'cn' : current?.provider === 'workbuddy-ai' ? 'global' : undefined
  return region === undefined || current === undefined ? null
    : <QuotaControl key={`${region}:${current.model}`} region={region} model={current.model} {...props} />
}

function QuotaControl({ region, model, t, openSettings }: {
  region: 'cn' | 'global'; model: string; t: WorkBuddyPluginCardInjected['t']; openSettings?: () => void
}) {
  const [quota, setQuota] = useState<WorkBuddyComposerQuota>()
  const [hover, setHover] = useState(false)
  const [pinned, setPinned] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const hoverTimer = useRef<number | undefined>(undefined)
  const panelId = useId()
  const open = hover || pinned

  useEffect(() => {
    let controller: AbortController | undefined
    const refresh = () => {
      controller?.abort()
      const request = new AbortController()
      controller = request
      void fetch(`${WORKBUDDY_STATUS_PATH}?${new URLSearchParams({ quota: region, model })}`, { signal: request.signal })
        .then(async response => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const data = await response.json() as WorkBuddyComposerQuota
          if (!request.signal.aborted) setQuota(data)
        })
        .catch(() => { if (!request.signal.aborted) setQuota({ unavailable: true }) })
    }
    const invalidate = () => { setQuota(undefined); refresh() }
    refresh()
    const timer = window.setInterval(refresh, 5_000)
    window.addEventListener('dsh-workbuddy:accounts-changed', invalidate)
    return () => {
      controller?.abort()
      window.clearInterval(timer)
      window.removeEventListener('dsh-workbuddy:accounts-changed', invalidate)
    }
  }, [region, model])

  useEffect(() => {
    if (!open) return
    const popup = panel.current
    const button = trigger.current
    if (popup === null || button === null) return
    const place = () => {
      const rect = button.getBoundingClientRect()
      popup.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`
      popup.style.bottom = `${window.innerHeight - rect.top}px`
    }
    place()
    if (typeof popup.showPopover === 'function') {
      popup.setAttribute('popover', 'manual')
      popup.showPopover()
    }
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) {
        setHover(false)
        setPinned(false)
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setHover(false)
      setPinned(false)
      if (pinned) trigger.current?.focus()
    }
    if (pinned) panel.current?.focus()
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    window.addEventListener('resize', place)
    return () => {
      if (popup.isConnected) popup.hidePopover?.()
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('resize', place)
    }
  }, [open, pinned])

  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])

  const credits = quota?.credits
  const packs = spendableCreditPackages(credits?.accounts ?? [])
  const plan = packs.find(pack => pack.capacityType === 4 && pack.size > 0 && pack.remain <= pack.size)
  const total = credits === undefined || credits.total < 0 ? undefined
    : credits.accounts.length === 0 ? credits.total : packs.reduce((sum, pack) => sum + pack.remain, 0)
  const summary = quota?.unavailable ? t('quotaUnavailable') : credits === undefined
    ? t(quota !== undefined && quota.accountId === undefined ? 'signedOut' : 'quotaLoading')
    : total === undefined ? t('quotaUnlimited') : t('quotaRemaining', { credits: total.toLocaleString() })
  const limit = quota?.limit

  return <div ref={root} onPointerEnter={event => {
    window.clearTimeout(hoverTimer.current)
    if (event.pointerType === 'mouse') setHover(true)
  }} onPointerLeave={() => { hoverTimer.current = window.setTimeout(() => setHover(false), 150) }}>
    <button ref={trigger} type="button" aria-expanded={open} aria-controls={panelId} onClick={() => {
      if (pinned) { setHover(false); setPinned(false) }
      else setPinned(true)
    }} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6, background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', padding: '3px 6px', cursor: 'pointer' }}>
      {summary}{plan === undefined ? null : <progress aria-label={t('creditBucketPlan')} value={plan.remain} max={plan.size} style={{ width: 38, height: 6 }} />}
    </button>
    {open ? <div id={panelId} ref={panel} tabIndex={-1} role="region" aria-label="WorkBuddy" style={{ position: 'fixed', inset: 'auto', margin: 0, width: 'max-content', maxWidth: 'min(300px, 80vw)', padding: 10, border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8, background: 'var(--dsw-alias-bg-module-platform)', color: 'var(--dsw-alias-label-primary)', boxShadow: '0 4px 16px #0004' }}>
      <div>{summary}</div>
      {plan === undefined ? null : <div>{t('creditBucketPlan')}: {plan.remain.toLocaleString()} / {plan.size.toLocaleString()}</div>}
      {(() => {
        const reward = packs.find(pack => pack.capacityType === 1 && pack.expiresAt !== undefined)
        return reward?.expiresAt === undefined ? null : <div>{t('creditBucketBonus')}: {reward.remain.toLocaleString()} · {t('creditPackageExpires', { time: new Date(reward.expiresAt).toLocaleString() })}</div>
      })()}
      {limit === undefined ? null : <div>{t(limit.kind === 'hard_credit' ? 'quotaExhausted' : 'quotaRateLimited', { time: new Date(limit.observedAt).toLocaleString() })}
        {limit.kind === 'soft_rate' ? ` · ${limit.retryAt === undefined ? t('quotaRetryUnknown') : t('quotaRetryAt', { time: new Date(limit.retryAt).toLocaleString() })}` : ''}</div>}
      {openSettings === undefined ? null : <button type="button" onClick={() => { setPinned(false); setHover(false); openSettings() }}>{t('quotaSettings')}</button>}
    </div> : null}
  </div>
}
