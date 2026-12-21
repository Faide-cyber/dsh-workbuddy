/**
 * Composer quota control: one compact pill beside the submit action plus a
 * popover with the selected account's real credit rows.
 *
 * Two rules shape the UI. Nothing is invented: a progress bar appears only for
 * a pack whose upstream `size` is a usable denominator, and a limit row appears
 * only for an observed upstream answer. Every row stays on one line, so a
 * timestamp never wraps and pushes the panel taller.
 *
 * @module dsh-workbuddy/client/ComposerQuota
 */

import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { formatCountdown, spendableCreditPackages } from '../display.ts'
import { WORKBUDDY_CONTROL_KEY_HEADER, WORKBUDDY_CONTROL_PATH, WORKBUDDY_STATUS_PATH, type WorkBuddyComposerQuota, type WorkBuddyLimitKind } from '../status-paths.ts'
import type { WorkBuddyPluginCardInjected } from './WorkBuddyPluginCard.tsx'
import { openSettingsSection } from './settings-navigation.ts'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'

export interface ModelDirectory {
  subscribe(listener: () => void): () => void
  getSnapshot(): { current?: { provider: string; model: string } }
}

const STYLE_ID = 'dsh-workbuddy-quota-style'
const STYLE = `
.dsh-workbuddy-quota{display:inline-flex;align-items:center;gap:9px;flex:0 0 auto;height:28px;box-sizing:border-box;padding:0 5px;border:0;border-radius:6px;background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;line-height:20px;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap}
.dsh-workbuddy-quota:hover,.dsh-workbuddy-quota[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-workbuddy-quota-window{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:min(380px,55vw)}

.dsh-workbuddy-quota-bar{display:block;width:40px;height:4px;border:0;border-radius:999px;overflow:hidden;background:var(--dsw-alias-border-l3);accent-color:var(--dsw-alias-label-secondary);-webkit-appearance:none;appearance:none}
.dsh-workbuddy-quota-bar::-webkit-progress-bar{background:var(--dsw-alias-border-l3);border-radius:999px}
.dsh-workbuddy-quota-bar::-webkit-progress-value{background:var(--dsw-alias-label-secondary);border-radius:999px}
.dsh-workbuddy-quota-bar::-moz-progress-bar{background:var(--dsw-alias-label-secondary);border-radius:999px}
.dsh-workbuddy-quota-count{display:flex;align-items:center;gap:8px;margin-top:5px;padding-top:5px;border-top:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-workbuddy-quota-count progress{flex:none}
.dsh-workbuddy-quota-pct{font-variant-numeric:tabular-nums}
.dsh-workbuddy-quota-popover{position:fixed;z-index:1000;width:min(320px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;box-sizing:border-box;padding:8px 10px;margin:0;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 4px 16px #0002;font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;outline:none}
.dsh-workbuddy-quota-row{display:flex;align-items:center;gap:10px;white-space:nowrap}
.dsh-workbuddy-quota-row+.dsh-workbuddy-quota-row{margin-top:5px;padding-top:5px;border-top:1px solid var(--dsw-alias-border-l2)}
.dsh-workbuddy-quota-row strong{font-weight:500}
.dsh-workbuddy-quota-time{color:var(--dsw-alias-label-tertiary)}
.dsh-workbuddy-quota-link{display:block;width:100%;margin-top:8px;padding:8px 0 0;border:0;border-top:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-link,var(--dsw-alias-label-primary));font:inherit;text-align:start;cursor:pointer}
.dsh-workbuddy-quota-link:hover{text-decoration:underline}
.dsh-workbuddy-quota-link:focus-visible{outline:2px solid var(--dsw-alias-border-l3);outline-offset:3px;border-radius:2px}
.dsh-workbuddy-quota-actions{display:flex;align-items:center;gap:4px;margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l2)}
.dsh-workbuddy-quota-switch{display:flex;align-items:center;gap:4px;min-width:0;flex:1 1 auto}
.dsh-workbuddy-quota-switch-label{flex:none;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-workbuddy-quota-auto{display:flex;align-items:center;gap:4px;min-width:0;flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dsh-workbuddy-quota-auto-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-workbuddy-quota-spacer{flex:1 1 auto;min-width:0}
.dsh-workbuddy-quota-trigger{display:inline-flex;align-items:center;gap:3px;flex:0 1 auto;min-width:0;max-width:80px;height:24px;box-sizing:border-box;padding:0 5px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer}
.dsh-workbuddy-quota-trigger:hover,.dsh-workbuddy-quota-trigger[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-workbuddy-quota-trigger:focus-visible{outline:2px solid var(--dsw-alias-border-l3);outline-offset:2px}
.dsh-workbuddy-quota-trigger-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-workbuddy-quota-chevron{flex:none;display:inline-flex;color:var(--dsw-alias-label-tertiary)}
.dsh-workbuddy-quota-menu{position:fixed;inset:auto;z-index:1001;margin:0;min-width:200px;max-width:min(280px,calc(100vw - 24px));box-sizing:border-box;padding:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 4px 16px #0002;font-size:13px;line-height:20px;outline:none}
.dsh-workbuddy-quota-menu-head{padding:6px 8px 4px;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dsh-workbuddy-quota-account{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;box-sizing:border-box;margin:0;padding:7px 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;text-align:start;cursor:pointer}
.dsh-workbuddy-quota-account:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-workbuddy-quota-account[aria-current=true]{font-weight:400}
.dsh-workbuddy-quota-account:disabled{cursor:default;opacity:.6}
.dsh-workbuddy-quota-account-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-workbuddy-quota-account-meta{flex:none;font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary)}
.dsh-workbuddy-quota-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dsh-workbuddy-quota-icon:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-workbuddy-quota-icon:focus-visible{outline:2px solid var(--dsw-alias-border-l3);outline-offset:2px}
.dsh-workbuddy-quota-hint{margin:2px 0 0;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
.dsh-workbuddy-quota-note{margin-top:6px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary)}
`

/** One pack or limit row: label, value, and an optional single-line timestamp. */
function QuotaRow(props: { label: string; value: string; time?: string }): ReactElement {
  return (
    <div className="dsh-workbuddy-quota-row">
      <span>{props.label}</span>
      <strong>{props.value}</strong>
      {props.time === undefined ? null : <span className="dsh-workbuddy-quota-time">{props.time}</span>}
    </div>
  )
}

/** The sidebar's own `settings-outline` glyph: rounded stroke, currentColor. */
function SettingsIcon(): ReactElement {
  return (
    <svg width="16" height="16" viewBox=".5 .5 15 15" fill="none" aria-hidden="true">
      <path vectorEffect="non-scaling-stroke" strokeWidth={1.5} stroke="currentColor" d="M8 9.75012C8.9665 9.75012 9.75 8.96662 9.75 8.00012C9.75 7.03362 8.9665 6.25012 8 6.25012C7.0335 6.25012 6.25 7.03362 6.25 8.00012C6.25 8.96662 7.0335 9.75012 8 9.75012Z" />
      <path vectorEffect="non-scaling-stroke" strokeWidth={1.5} stroke="currentColor" strokeMiterlimit={10} d="M13.0107 7.79377C12.9505 7.89401 12.9205 7.94413 12.9205 7.99951C12.9205 8.0549 12.9505 8.10502 13.0106 8.20528L13.9849 9.83006C14.045 9.93029 14.0751 9.9804 14.0751 10.0358C14.0751 10.0911 14.045 10.1413 13.9849 10.2415L13.0037 11.8777C12.9468 11.9726 12.9184 12.0201 12.8725 12.0461C12.8267 12.072 12.7713 12.072 12.6607 12.072H10.6704C10.5598 12.072 10.5045 12.072 10.4586 12.098C10.4128 12.1239 10.3843 12.1714 10.3274 12.2662L9.33825 13.9142C9.28133 14.009 9.25287 14.0564 9.20703 14.0823C9.16118 14.1083 9.10588 14.1083 8.99529 14.1083H7.00486C6.89426 14.1083 6.83896 14.1083 6.79312 14.0823C6.74727 14.0564 6.71881 14.009 6.6619 13.9142L5.67273 12.2662C5.61581 12.1714 5.58735 12.1239 5.54151 12.098C5.49566 12.072 5.44036 12.072 5.32977 12.072H3.33945C3.2288 12.072 3.17347 12.072 3.12761 12.0461C3.08176 12.0201 3.0533 11.9726 2.9964 11.8777L2.0152 10.2415C1.9551 10.1413 1.92505 10.0911 1.92505 10.0358C1.92505 9.9804 1.9551 9.93029 2.0152 9.83006L2.98951 8.20528C3.04963 8.10502 3.07969 8.0549 3.07969 7.99951C3.07968 7.94413 3.04961 7.89401 2.98946 7.79377L2.01529 6.17011C1.95514 6.06987 1.92507 6.01975 1.92507 5.96437C1.92506 5.90899 1.95512 5.85886 2.01524 5.7586L2.9964 4.1224C3.0533 4.0275 3.08176 3.98005 3.12761 3.95408C3.17347 3.92811 3.2288 3.92811 3.33945 3.92811H5.32977C5.44036 3.92811 5.49566 3.92811 5.54151 3.90216C5.58735 3.87621 5.61581 3.82879 5.67273 3.73397L6.6619 2.08599C6.71881 1.99116 6.74727 1.94375 6.79312 1.9178C6.83896 1.89185 6.89426 1.89185 7.00486 1.89185H8.99529C9.10588 1.89185 9.16118 1.89185 9.20703 1.9178C9.25287 1.94375 9.28133 1.99116 9.33825 2.08599L10.3274 3.73397C10.3843 3.82879 10.4128 3.87621 10.4586 3.90216C10.5045 3.92811 10.5598 3.92811 10.6704 3.92811H12.6607C12.7713 3.92811 12.8267 3.92811 12.8725 3.95408C12.9184 3.98005 12.9468 4.0275 13.0037 4.1224L13.9849 5.7586C14.045 5.85886 14.0751 5.90899 14.0751 5.96437C14.0751 6.01975 14.045 6.06987 13.9849 6.17011L13.0107 7.79377Z" />
    </svg>
  )
}

/** A small downward caret for the account menu trigger. */
function CaretDown(): ReactElement {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
      <path d="M2.2 3.6 5 6.4l2.8-2.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** One refusal's label; `daily_model` is the only kind an automatic switch acts on. */
function limitLabel(kind: WorkBuddyLimitKind, t: WorkBuddyPluginCardInjected['t']): string {
  if (kind === 'daily_model') return t('quotaDailyShort')
  if (kind === 'model_busy') return t('quotaBusyShort')
  if (kind === 'cycle_quota') return t('quotaCycleShort')
  if (kind === 'credits_exhausted') return t('quotaCreditsShort')
  return t('quotaUnknownShort')
}

/** `12/21 19:27`: short enough to keep a row on one line. */
function shortTime(value: number): string {
  const date = new Date(value)
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function ComposerQuota({ directory, ...props }: {
  directory: ModelDirectory
  t: WorkBuddyPluginCardInjected['t']
}) {
  const { current } = useSyncExternalStore(listener => directory.subscribe(listener), () => directory.getSnapshot())
  const region = current?.provider === 'workbuddy-cn' ? 'cn' : current?.provider === 'workbuddy-ai' ? 'global' : undefined
  return region === undefined || current === undefined ? null
    : <QuotaControl key={`${region}:${current.model}`} region={region} model={current.model} {...props} />
}

function QuotaControl({ region, model, t }: {
  region: 'cn' | 'global'; model: string; t: WorkBuddyPluginCardInjected['t']
}) {
  const [quota, setQuota] = useState<WorkBuddyComposerQuota>()
  const [open, setOpen] = useState(false)
  const pinned = useRef(false)
  const dismissTimer = useRef<number | undefined>(undefined)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const [now, setNow] = useState(() => Date.now())

  /** One control write; the quota read below repaints the result. */
  const control = async (body: unknown): Promise<void> => {
    const key = quota?.controlKey
    if (key === undefined) return
    setBusy(true)
    setNotice(undefined)
    try {
      const response = await fetch(WORKBUDDY_CONTROL_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [WORKBUDDY_CONTROL_KEY_HEADER]: key },
        body: JSON.stringify(body),
      })
      if (!response.ok) setNotice(t('quotaSwitchFailed', { message: `HTTP ${response.status}` }))
      else window.dispatchEvent(new Event('dsh-workbuddy:accounts-changed'))
    } catch (error: unknown) {
      setNotice(t('quotaSwitchFailed', { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (document.getElementById(STYLE_ID) !== null) return
    const tag = document.createElement('style')
    tag.id = STYLE_ID
    tag.textContent = STYLE
    document.head.append(tag)
  }, [])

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
    // An account switch must not leave the previous account's figure on screen.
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

  useEffect(() => () => window.clearTimeout(dismissTimer.current), [])

  // Countdown for a recorded limit: ticks only while the popover shows one.
  const hasReset = open && quota?.limit?.resetAt !== undefined
  useEffect(() => {
    if (!hasReset) return
    setNow(Date.now())
    const timer = window.setInterval(() => { setNow(Date.now()) }, 1_000)
    return () => { window.clearInterval(timer) }
  }, [hasReset])

  useEffect(() => {
    if (!menuOpen) return
    const popup = menuRef.current
    const anchor = menuTrigger.current
    if (popup === null || anchor === null) return
    const place = () => {
      const rect = anchor.getBoundingClientRect()
      const box = popup.getBoundingClientRect()
      const left = Math.min(Math.max(12, rect.left), window.innerWidth - box.width - 12)
      const below = rect.bottom + 6
      const above = rect.top - box.height - 6
      popup.style.left = `${left}px`
      popup.style.top = `${below + box.height > window.innerHeight - 12 && above >= 12 ? above : below}px`
    }
    if (typeof popup.showPopover === 'function') {
      popup.setAttribute('popover', 'manual')
      popup.showPopover()
    }
    place()
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchor.contains(event.target) && !popup.contains(event.target)) setMenuOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setMenuOpen(false)
      anchor.focus()
    }
    window.addEventListener('resize', place)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape, true)
    return () => {
      if (popup.isConnected) popup.hidePopover?.()
      window.removeEventListener('resize', place)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape, true)
    }
  }, [menuOpen])

  useEffect(() => {
    // Switching the model invalidates whatever the panel was showing.
    setOpen(false)
    pinned.current = false
  }, [model])

  useLayoutEffect(() => {
    const popup = panel.current
    const anchor = trigger.current
    if (!open || popup === null || anchor === null) return
    const place = () => {
      const rect = anchor.getBoundingClientRect()
      const box = popup.getBoundingClientRect()
      const left = Math.min(Math.max(12, rect.right - box.width), window.innerWidth - box.width - 12)
      const above = rect.top - box.height - 8
      popup.style.left = `${Math.max(12, left)}px`
      popup.style.top = `${above >= 12 ? above : rect.bottom + 8}px`
    }
    place()
    if (typeof popup.showPopover === 'function') {
      popup.setAttribute('popover', 'manual')
      popup.showPopover()
    }
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchor.contains(event.target) && !popup.contains(event.target)) dismiss()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      dismiss()
      trigger.current?.focus()
    }
    window.addEventListener('resize', place)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      if (popup.isConnected) popup.hidePopover?.()
      window.removeEventListener('resize', place)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [open])

  const dismiss = (): void => {
    window.clearTimeout(dismissTimer.current)
    pinned.current = false
    setOpen(false)
  }

  const enter = (): void => {
    window.clearTimeout(dismissTimer.current)
    setOpen(true)
  }
  const leave = (): void => {
    window.clearTimeout(dismissTimer.current)
    if (!pinned.current) dismissTimer.current = window.setTimeout(dismiss, 150)
  }

  const credits = quota?.credits
  const packs = spendableCreditPackages(credits?.accounts ?? [])
  const plan = packs.find(pack => pack.capacityType === 4 && pack.size > 0 && pack.remain <= pack.size)
  const reward = packs.find(pack => pack.capacityType === 1 && pack.expiresAt !== undefined)
  const total = credits === undefined || credits.total < 0 ? undefined
    : credits.accounts.length === 0 ? credits.total : packs.reduce((sum, pack) => sum + pack.remain, 0)
  const limit = quota?.limit
  const summary = quota?.unavailable ? t('quotaUnavailable') : credits === undefined
    ? t(quota !== undefined && quota.accountId === undefined ? 'signedOut' : 'quotaLoading')
    : total === undefined ? t('quotaUnlimited') : t('quotaRemaining', { credits: total.toLocaleString() })
  // The bar's denominator is today's highest observed total; the numerator is
  // the live spendable total. Without a mark (or when unlimited) the compact
  // control falls back to the plain text.
  const display = quota?.quotaDisplay ?? 'bar'
  const highest = quota?.todayHighest !== undefined && quota.todayHighest > 0 ? quota.todayHighest : undefined
  const ratio = total !== undefined && highest !== undefined ? Math.max(0, Math.min(1, total / highest)) : undefined
  const ratioLabel = total !== undefined && highest !== undefined
    ? t('quotaTodayRatio', { remaining: total.toLocaleString(), total: highest.toLocaleString() })
    : summary
  // A refused model with a known reset: the remaining window runs from the
  // observation to the reset time.
  const resetAt = limit?.resetAt
  const observedAt = limit?.observedAt
  const countdown = resetAt !== undefined && observedAt !== undefined && resetAt > now
    ? {
      remainingMs: resetAt - now,
      spanMs: Math.max(1, resetAt - observedAt),
    }
    : undefined

  if (display === 'off') return null

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="dsh-workbuddy-quota"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onMouseEnter={enter}
        onMouseLeave={leave}
        onClick={() => {
          window.clearTimeout(dismissTimer.current)
          if (pinned.current) { dismiss(); return }
          pinned.current = true
          setOpen(true)
        }}
      >
        <span className="dsh-workbuddy-quota-window">
          {display === 'percent'
            ? <span className="dsh-workbuddy-quota-pct">{ratio === undefined ? summary : `${Math.round(ratio * 100)}%`}</span>
            : ratio === undefined
              ? <span>{summary}</span>
              : <progress className="dsh-workbuddy-quota-bar" max={1} value={ratio} aria-label={ratioLabel} title={ratioLabel} />}
        </span>
      </button>
      {open
        ? (
          <div
            id={panelId}
            ref={panel}
            role="dialog"
            aria-label={t('quotaDetails')}
            tabIndex={-1}
            className="dsh-workbuddy-quota-popover"
            onMouseEnter={enter}
            onMouseLeave={leave}
          >
            <QuotaRow label={t('quotaTotal')} value={ratio === undefined ? summary : ratioLabel} />
            {plan === undefined ? null : (
              <QuotaRow
                label={t('creditBucketPlan')}
                value={`${plan.remain.toLocaleString()} / ${plan.size.toLocaleString()}`}
                {...plan.expiresAt === undefined ? {} : { time: t('quotaExpiresAt', { time: shortTime(plan.expiresAt) }) }}
              />
            )}
            {reward === undefined ? null : (
              <QuotaRow
                label={t('creditBucketBonus')}
                value={reward.remain.toLocaleString()}
                {...reward.expiresAt === undefined ? {} : { time: t('quotaExpiresAt', { time: shortTime(reward.expiresAt) }) }}
              />
            )}
            {limit === undefined ? null : (
              <QuotaRow
                label={limitLabel(limit.kind, t)}
                value={shortTime(limit.observedAt)}
                {...limit.resetAt === undefined ? {} : { time: t('quotaRetryAt', { time: shortTime(limit.resetAt) }) }}
              />
            )}
            {countdown === undefined ? null : (
              <div className="dsh-workbuddy-quota-count">
                <progress className="dsh-workbuddy-quota-bar" max={countdown.spanMs} value={countdown.remainingMs} aria-hidden="true" />
                <span>{t('quotaResetCountdown', { time: formatCountdown(countdown.remainingMs) })}</span>
              </div>
            )}
            <div className="dsh-workbuddy-quota-actions">
              <span className="dsh-workbuddy-quota-switch">
                <span className="dsh-workbuddy-quota-switch-label">{t('quotaSwitchAccount')}</span>
                <button
                  ref={menuTrigger}
                  type="button"
                  className="dsh-workbuddy-quota-trigger"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-controls={menuOpen ? menuId : undefined}
                  disabled={busy || (quota?.accounts?.length ?? 0) < 2}
                  onClick={() => { setMenuOpen(value => !value) }}
                >
                  <span className="dsh-workbuddy-quota-trigger-label">
                    {quota?.accounts?.find(account => account.id === quota.accountId)?.label ?? '—'}
                  </span>
                  <span className="dsh-workbuddy-quota-chevron"><CaretDown /></span>
                </button>
                <span className="dsh-workbuddy-quota-spacer" aria-hidden="true" />
                <span className="dsh-workbuddy-quota-auto" title={t('quotaAutoSwitchHint')}>
                  <Switch
                    checked={quota?.autoSwitchOnLimit === true}
                    label={t('quotaAutoSwitch')}
                    disabled={busy || quota?.controlKey === undefined}
                    onChange={enabled => { void control({ action: 'setAutoSwitchOnLimit', enabled }) }}
                  />
                  <span className="dsh-workbuddy-quota-auto-label">{t('quotaAutoSwitch')}</span>
                </span>
                <button
                  type="button"
                  className="dsh-workbuddy-quota-icon"
                  aria-label={t('quotaSettings')}
                  title={t('quotaSettings')}
                  onClick={() => {
                    dismiss()
                    openSettingsSection({
                      lookups: {
                        trigger: () => {
                          const element = document.querySelector<HTMLButtonElement>('[data-slot="sidebar.settings"] button')
                          return element === null ? undefined : { label: element.textContent?.trim() ?? '', click: () => { element.click() }, get expanded() { return element.getAttribute('aria-expanded') === 'true' } }
                        },
                        menuEntry: () => {
                          const element = document.querySelector<HTMLButtonElement>('[role="menu"] button[role="menuitem"]:not([aria-haspopup])')
                          return element === null ? undefined : { label: element.textContent?.trim() ?? '', click: () => { element.click() } }
                        },
                        panelRows: () => [...document.querySelectorAll<HTMLButtonElement>('[data-shortcut-modal="settings"] nav button')]
                          .map(element => ({ label: element.textContent?.trim() ?? '', click: () => { element.click() } })),
                      },
                      navLabel: t('nav'),
                      clock: {
                        schedule: (run, delay) => window.setInterval(run, delay),
                        cancel: handle => { window.clearInterval(handle) },
                      },
                    })
                  }}
                >
                  <SettingsIcon />
                </button>
              </span>
            </div>
            {menuOpen
              ? (
                <div ref={menuRef} id={menuId} role="menu" tabIndex={-1} aria-label={t('quotaSwitchAccount')} className="dsh-workbuddy-quota-menu">
                  <div className="dsh-workbuddy-quota-menu-head">{t('quotaSwitchAccount')}</div>
                  {(quota?.accounts ?? []).map(account => (
                    <button
                      key={account.id}
                      type="button"
                      role="menuitem"
                      className="dsh-workbuddy-quota-account"
                      aria-current={account.selected ? true : undefined}
                      disabled={busy || account.selected}
                      onClick={() => {
                        setMenuOpen(false)
                        if (!account.selected) void control({ action: 'selectAccount', region, accountId: account.id })
                      }}
                    >
                      <span className="dsh-workbuddy-quota-account-name">{account.label}</span>
                      {account.selected ? <span className="dsh-workbuddy-quota-account-meta">{t('quotaCurrent')}</span> : null}
                    </button>
                  ))}
                </div>
              )
              : null}
            {(quota?.accounts?.length ?? 0) < 2 ? <p className="dsh-workbuddy-quota-hint">{t('quotaNoOtherAccount')}</p> : null}
            {quota?.autoSwitchOnLimit === true && (quota?.accounts?.length ?? 0) >= 2 && !quota.accounts?.some(account => account.backup === true)
              ? <p className="dsh-workbuddy-quota-hint">{t('quotaNoBackup')}</p>
              : null}
            <p className="dsh-workbuddy-quota-hint">{t('quotaAutoSwitchHint')}</p>
            {quota?.lastAutoSwitch === undefined ? null : (
              <p className="dsh-workbuddy-quota-note">
                {t('quotaAutoSwitched', {
                  model: quota.lastAutoSwitch.model,
                  account: quota.accounts?.find(account => account.id === quota.lastAutoSwitch?.to)?.label ?? quota.lastAutoSwitch.to,
                })}
              </p>
            )}
            {notice === undefined ? null : <p className="dsh-workbuddy-quota-note">{notice}</p>}
          </div>
        )
        : null}
    </>
  )
}
