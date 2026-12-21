/**
 * Open the shell-owned Settings panel on the WorkBuddy section.
 *
 * The shell exposes no section-navigation service: its sidebar trigger opens
 * the panel, and a signed-in account keeps that trigger behind an avatar menu
 * whose first entry is Settings. This walks that UI instead of jumping to the
 * plugin page. Every step mounts asynchronously, so one bounded retry loop
 * advances through them and stops at the first WorkBuddy row it finds.
 *
 * The module is DOM-free on purpose: the host supplies three lookups and a
 * timer, which keeps the walk testable without a browser.
 *
 * @module dsh-workbuddy/client/settings-navigation
 */

/** Anything with a label that can be clicked. */
export interface SettingsNavigationTarget {
  readonly label: string
  click(): void
  expanded?: boolean
}

/** The three lookups the walk needs, plus the timer that paces it. */
export interface SettingsNavigationLookups {
  /** The sidebar Settings trigger. */
  trigger: () => SettingsNavigationTarget | undefined
  /** The avatar menu's Settings entry, present only while that menu is open. */
  menuEntry: () => SettingsNavigationTarget | undefined
  /** Every navigation row of the Settings panel, empty until it mounts. */
  panelRows: () => readonly SettingsNavigationTarget[]
}

export interface SettingsNavigationClock {
  schedule: (run: () => void, delayMs: number) => number
  cancel: (handle: number) => void
}

const MAX_ATTEMPTS = 40
const INTERVAL_MS = 50

/**
 * @returns false when the sidebar has no Settings trigger at all, so the caller
 * can fall back instead of silently doing nothing.
 */
export function openSettingsSection(options: {
  lookups: SettingsNavigationLookups
  navLabel: string
  clock: SettingsNavigationClock
  attempts?: number
  intervalMs?: number
}): boolean {
  const { lookups, navLabel, clock } = options
  const trigger = lookups.trigger()
  if (trigger === undefined) return false
  trigger.click()

  let menuOpened = false
  let seen = 0
  const handle = clock.schedule(() => {
    seen += 1
    const row = lookups.panelRows().find(candidate => candidate.label === navLabel)
    if (row !== undefined) {
      clock.cancel(handle)
      row.click()
      return
    }
    if (!menuOpened && trigger.expanded === true) {
      const entry = lookups.menuEntry()
      if (entry !== undefined) {
        menuOpened = true
        entry.click()
      }
    }
    if (seen >= (options.attempts ?? MAX_ATTEMPTS)) clock.cancel(handle)
  }, options.intervalMs ?? INTERVAL_MS)
  return true
}
