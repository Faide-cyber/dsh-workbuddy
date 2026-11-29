/**
 * Browser half: announce a failed check-in outside the Settings card.
 *
 * The card only renders while Settings is open, so an automated check-in that
 * failed overnight is invisible until the user goes looking. This watcher polls
 * the same token-free status document the card reads and raises one system
 * notification per failure, using the failure's own timestamp as the dedupe key
 * so a reload cannot re-announce yesterday's error.
 *
 * @module dsh-workbuddy/client/checkin-notice
 */

import { pendingCheckinNotices } from '../display.ts'
import { WORKBUDDY_STATUS_PATH } from '../status-paths.ts'
import type { WorkBuddyWebStatus } from '../status-paths.ts'

/** Storage key holding the last announced failure timestamp per account. */
const STORAGE_KEY = 'dsh-workbuddy.checkin-notice'

/**
 * Same cadence as the host's background tick. Polling the status route is
 * cheap (its credit reads are TTL-cached) and keeps the watcher free of any
 * new host-side channel.
 */
const POLL_INTERVAL_MS = 5 * 60_000

/** Copy the watcher needs; the card's locale namespace supplies it. */
export interface CheckinNoticeCopy {
  title: string
  /** `签到失败：{message}` */
  failed: string
  /** No notification channel in this browser; the card still shows it. */
  unsupported: string
}

function readAnnounced(): Record<string, number> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (raw === null || raw === undefined || raw === '') return {}
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return {}
    const announced: Record<string, number> = {}
    for (const [accountId, at] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof at === 'number' && Number.isFinite(at)) announced[accountId] = at
    }
    return announced
  } catch {
    // Storage can be blocked or hold garbage; announcing again beats throwing.
    return {}
  }
}

function writeAnnounced(announced: Record<string, number>): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(announced))
  } catch {
    // A full or blocked store only costs a possible repeat notification.
  }
}

/**
 * Start the watcher.
 *
 * @param copy - localized strings; `title` names the plugin so a notification
 *   arriving hours later still says what it is about.
 * @returns a disposer that stops the timer.
 */
export function startCheckinNotifier(copy: CheckinNoticeCopy): () => void {
  const notifications = (globalThis as { Notification?: typeof Notification }).Notification
  if (notifications === undefined) {
    // Nothing to raise: say so once in the console rather than polling forever.
    console.warn(`[dsh-workbuddy] ${copy.unsupported}`)
    return () => {}
  }

  let stopped = false
  const tick = async (): Promise<void> => {
    if (stopped) return
    try {
      const response = await fetch(WORKBUDDY_STATUS_PATH, { headers: { 'Accept': 'application/json' } })
      if (!response.ok) return
      const document = await response.json() as WorkBuddyWebStatus
      if (stopped || document.status === 'error') return
      const announced = readAnnounced()
      const pending = pendingCheckinNotices(document.regions ?? [], announced)
      if (pending.length === 0) return
      // `default` means nobody was ever asked: DSH Desktop answers the prompt
      // itself, and a browser tab that refuses simply leaves the failure on the
      // card. Asking here — not at boot — keeps the prompt tied to a real event.
      if (notifications.permission === 'denied') return
      const permission = notifications.permission === 'granted'
        ? 'granted'
        : await notifications.requestPermission()
      if (stopped || permission !== 'granted') return
      for (const notice of pending) {
        const body = copy.failed.replace('{message}', notice.message)
        new notifications(copy.title, {
          body: notice.nickname === undefined ? body : `${notice.nickname} · ${body}`,
          tag: `dsh-workbuddy-checkin-${notice.accountId}`,
        })
        announced[notice.accountId] = notice.at
      }
      writeAnnounced(announced)
    } catch {
      // A failed poll is not a failed check-in; the next tick retries.
    }
  }

  void tick()
  const timer = setInterval(() => { void tick() }, POLL_INTERVAL_MS)
  return () => {
    stopped = true
    clearInterval(timer)
  }
}