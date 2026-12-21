import { expect, it } from 'vitest'
import { openSettingsSection, type SettingsNavigationClock, type SettingsNavigationLookups } from '../src/client/settings-navigation.ts'

/** An interval clock the test drives by hand; a job keeps running until cancelled. */
function fakeClock(): SettingsNavigationClock & { tick(): void; pending(): number } {
  const jobs = new Map<number, () => void>()
  let next = 1
  return {
    schedule: run => { const handle = next; next += 1; jobs.set(handle, run); return handle },
    cancel: handle => { jobs.delete(handle) },
    tick: () => { for (const run of [...jobs.values()]) run() },
    pending: () => jobs.size,
  }
}

function target(label: string, clicks: string[], onClick?: () => void) {
  return {
    label,
    click: () => { clicks.push(label); onClick?.() },
  }
}

it('reports failure when the sidebar has no Settings trigger', () => {
  const lookups: SettingsNavigationLookups = { trigger: () => undefined, menuEntry: () => undefined, panelRows: () => [] }
  expect(openSettingsSection({ lookups, navLabel: 'WorkBuddy', clock: fakeClock() })).toBe(false)
})

it('picks the WorkBuddy row once the panel is mounted', () => {
  const clicks: string[] = []
  const clock = fakeClock()
  let mounted = false
  const lookups: SettingsNavigationLookups = {
    trigger: () => ({ ...target('trigger', clicks, () => { mounted = true }), expanded: true }),
    menuEntry: () => undefined,
    panelRows: () => (mounted ? [target('模型', clicks), target('WorkBuddy', clicks)] : []),
  }

  expect(openSettingsSection({ lookups, navLabel: 'WorkBuddy', clock })).toBe(true)
  clock.tick()
  expect(clicks).toEqual(['trigger', 'WorkBuddy'])
  expect(clock.pending()).toBe(0)
})

it('walks through the account menu before the panel', () => {
  const clicks: string[] = []
  const clock = fakeClock()
  const state = { menu: false, panel: false }
  const lookups: SettingsNavigationLookups = {
    trigger: () => ({ ...target('trigger', clicks, () => { state.menu = true }), expanded: true }),
    menuEntry: () => (state.menu ? target('menu-entry', clicks, () => { state.panel = true }) : undefined),
    panelRows: () => (state.panel ? [target('WorkBuddy', clicks)] : []),
  }

  openSettingsSection({ lookups, navLabel: 'WorkBuddy', clock })
  clock.tick()
  expect(clicks).toEqual(['trigger', 'menu-entry'])
  clock.tick()
  expect(clicks).toEqual(['trigger', 'menu-entry', 'WorkBuddy'])
  expect(clock.pending()).toBe(0)
})

it('stops retrying when the panel never appears', () => {
  const clicks: string[] = []
  const clock = fakeClock()
  const lookups: SettingsNavigationLookups = {
    trigger: () => ({ ...target('trigger', clicks), expanded: false }),
    menuEntry: () => undefined,
    panelRows: () => [],
  }

  openSettingsSection({ lookups, navLabel: 'WorkBuddy', clock, attempts: 3 })
  for (let round = 0; round < 5; round += 1) clock.tick()
  expect(clicks).toEqual(['trigger'])
  expect(clock.pending()).toBe(0)
})
