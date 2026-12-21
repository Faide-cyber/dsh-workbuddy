/**
 * Bridge to the shell-owned Settings panel.
 *
 * The panel's section navigation is not a service: the shell passes
 * `openSettings(sectionId)` to its `settings.notice` slot. WorkBuddy registers
 * a render-null occupant there purely to receive that callback, so the quota
 * popover can open Settings → WorkBuddy instead of the plugin page.
 */

/** Section id this plugin registers in `settings.section`. */
export const WORKBUDDY_SETTINGS_SECTION = 'workbuddy-ai'

let opener: ((sectionId?: string) => void) | undefined

/** Remember (or forget) the shell's Settings navigation callback. */
export function setWorkBuddySettingsOpener(next: ((sectionId?: string) => void) | undefined): void {
  opener = next
}

/** Open Settings directly on the WorkBuddy section; false when the shell is absent. */
export function openWorkBuddySettings(): boolean {
  if (opener === undefined) return false
  opener(WORKBUDDY_SETTINGS_SECTION)
  return true
}
