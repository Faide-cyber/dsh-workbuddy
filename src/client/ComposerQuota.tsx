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
import { spendableCreditPackages } from '../display.ts'
import { WORKBUDDY_CONTROL_KEY_HEADER, WORKBUDDY_CONTROL_PATH, WORKBUDDY_STATUS_PATH, type WorkBuddyComposerQuota, type WorkBuddyLimitKind } from '../status-paths.ts'
import type { WorkBuddyPluginCardInjected } from './WorkBuddyPluginCard.tsx'
import { openSettingsSection } from './settings-navigation.ts'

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
.dsh-workbuddy-quota-popover{position:fixed;z-index:1000;width:max-content;max-width:min(336px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;box-sizing:border-box;padding:8px 10px;margin:0;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 4px 16px #0002;font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;outline:none}
.dsh-workbuddy-quota-row{display:flex;align-items:center;gap:10px;white-space:nowrap}
.dsh-workbuddy-quota-row+.dsh-workbuddy-quota-row{margin-top:5px;padding-top:5px;border-top:1px solid var(--dsw-alias-border-l2)}
.dsh-workbuddy-quota-row strong{font-weight:500}
.dsh-workbuddy-quota-time{color:var(--dsw-alias-label-tertiary)}
.dsh-workbuddy-quota-link{display:block;width:100%;margin-top:8px;padding:8px 0 0;border:0;border-top:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-link,var(--dsw-alias-label-primary));font:inherit;text-align:start;cursor:pointer}
.dsh-workbuddy-quota-link:hover{text-decoration:underline}
.dsh-workbuddy-quota-link:focus-visible{outline:2px solid var(--dsw-alias-border-l3);outline-offset:3px;border-radius:2px}
.dsh-workbuddy-quota-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l2)}
.dsh-workbuddy-quota-switch{display:flex;align-items:center;gap:4px;min-width:0}
.dsh-workbuddy-quota-select{flex:0 1 auto;min-width:0;max-width:150px;height:24px;padding:0 4px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-2,transparent);color:inherit;font:inherit;cursor:pointer}
.dsh-workbuddy-quota-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dsh-workbuddy-quota-icon:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-workbuddy-quota-icon:focus-visible{outline:2px solid var(--dsw-alias-border-l3);outline-offset:2px}
.dsh-workbuddy-quota-toggle{display:flex;align-items:center;gap:8px;margin-top:6px;color:var(--dsw-alias-label-secondary)}
.dsh-workbuddy-quota-toggle input{accent-color:var(--dsw-alias-brand-primary, #4b8cff);color-scheme:dark}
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

/** The gear that opens Settings on the WorkBuddy section, drawn inline. */
function SettingsIcon(): ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 5.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2Zm0 4a1.4 1.4 0 1 1 0-2.8 1.4 1.4 0 0 1 0 2.8Z" fill="currentColor" />
      <path d="M6.9 1h2.2l.3 1.6c.4.1.8.3 1.1.6l1.5-.8 1.6 1.6-.8 1.5c.3.3.5.7.6 1.1l1.6.3v2.2l-1.6.3c-.1.4-.3.8-.6 1.1l.8 1.5-1.6 1.6-1.5-.8c-.3.3-.7.5-1.1.6L9.1 15H6.9l-.3-1.6a3.5 3.5 0 0 1-1.1-.6l-1.5.8-1.6-1.6.8-1.5a3.5 3.5 0 0 1-.6-1.1L1 8.1V5.9l1.6-.3c.1-.4.3-.8.6-1.1l-.8-1.5L4 1.4l1.5.8c.3-.3.7-.5 1.1-.6L6.9 1Zm.2 1.2-.3 1.3-.5.2c-.4.1-.8.3-1.1.7l-.4.4-1.2-.7-.5.5.7 1.2-.4.4c-.4.3-.6.7-.7 1.1l-.2.5-1.3.3v.6l1.3.3.2.5c.1.4.3.8.7 1.1l.4.4-.7 1.2.5.5 1.2-.7.4.4c.3.4.7.6 1.1.7l.5.2.3 1.3h.6l.3-1.3.5-.2c.4-.1.8-.3 1.1-.7l.4-.4 1.2.7.5-.5-.7-1.2.4-.4c.4-.3.6-.7.7-1.1l.2-.5 1.3-.3v-.6l-1.3-.3-.2-.5a2.5 2.5 0 0 0-.7-1.1l-.4-.4.7-1.2-.5-.5-1.2.7-.4-.4a2.5 2.5 0 0 0-1.1-.7l-.5-.2L7.6 2.2h-.5Z" fill="currentColor" />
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
          {plan === undefined
            ? <span>{summary}</span>
            : <progress className="dsh-workbuddy-quota-bar" max={plan.size} value={plan.remain} aria-label={summary} />}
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
            <QuotaRow label={t('quotaTotal')} value={summary} />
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
            <div className="dsh-workbuddy-quota-actions">
              <span className="dsh-workbuddy-quota-switch">
                <select
                  className="dsh-workbuddy-quota-select"
                  aria-label={t('quotaSwitchAccount')}
                  value={quota?.accountId ?? ''}
                  disabled={busy || (quota?.accounts?.length ?? 0) < 2}
                  onChange={event => {
                    const accountId = event.currentTarget.value
                    if (accountId !== '' && accountId !== quota?.accountId) {
                      void control({ action: 'selectAccount', region, accountId })
                    }
                  }}
                >
                  {(quota?.accounts ?? []).map(account => (
                    <option key={account.id} value={account.id}>
                      {account.label}{account.selected ? ` · ${t('quotaCurrent')}` : ''}
                    </option>
                  ))}
                </select>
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
            {(quota?.accounts?.length ?? 0) < 2 ? <p className="dsh-workbuddy-quota-hint">{t('quotaNoOtherAccount')}</p> : null}
            <label className="dsh-workbuddy-quota-toggle">
              <input
                type="checkbox"
                checked={quota?.autoSwitchOnLimit === true}
                disabled={busy || quota?.controlKey === undefined}
                onChange={event => { void control({ action: 'setAutoSwitchOnLimit', enabled: event.currentTarget.checked }) }}
              />
              <span>{t('quotaAutoSwitch')}</span>
            </label>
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
