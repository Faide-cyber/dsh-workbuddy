import { expect, it } from 'vitest'
import { openSettingsSection, type SettingsNavigationClock } from '../src/client/settings-navigation.ts'

interface FakeElement {
  textContent: string | null
  click(): void
  getAttribute(name: string): string | null
  querySelectorAll(selector: string): FakeElement[]
}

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

function fakeElement(name: string, clicks: string[], attributes: Record<string, string> = {}, rows: FakeElement[] = []): FakeElement {
  return {
    textContent: attributes['text'] ?? null,
    click: () => { clicks.push(name) },
    getAttribute: key => attributes[key] ?? null,
    querySelectorAll: () => rows,
  }
}

it('reports failure when the sidebar has no Settings trigger', () => {
  expect(openSettingsSection({ document: { querySelector: () => null }, navLabel: 'WorkBuddy', clock: fakeClock() })).toBe(false)
})

it('picks the WorkBuddy row once the panel is mounted', () => {
  const clicks: string[] = []
  const clock = fakeClock()
  const state = { mounted: false }
  const row = fakeElement('row', clicks, { text: 'WorkBuddy' })
  const panel = fakeElement('panel', clicks, {}, [fakeElement('other', clicks, { text: '模型' }), row])
  const trigger = fakeElement('trigger', clicks, { 'aria-expanded': 'true' })
  trigger.click = () => { clicks.push('trigger'); state.mounted = true }
  const document = {
    querySelector: (selector: string) => selector === '[data-slot="sidebar.settings"] button' ? trigger
      : selector === '[data-shortcut-modal="settings"]' ? (state.mounted ? panel : null)
        : null,
  }

  expect(openSettingsSection({ document, navLabel: 'WorkBuddy', clock })).toBe(true)
  clock.tick()
  expect(clicks).toEqual(['trigger', 'row'])
  expect(clock.pending()).toBe(0)
})

it('walks through the account menu before the panel', () => {
  const clicks: string[] = []
  const clock = fakeClock()
  const state = { menu: false, panel: false }
  const row = fakeElement('row', clicks, { text: 'WorkBuddy' })
  const panel = fakeElement('panel', clicks, {}, [row])
  const entry = fakeElement('menu-entry', clicks)
  entry.click = () => { clicks.push('menu-entry'); state.panel = true }
  const trigger = fakeElement('trigger', clicks, { 'aria-expanded': 'true' })
  trigger.click = () => { clicks.push('trigger'); state.menu = true }
  const document = {
    querySelector: (selector: string) => {
      if (selector === '[data-slot="sidebar.settings"] button') return trigger
      if (selector === '[data-shortcut-modal="settings"]') return state.panel ? panel : null
      if (selector.startsWith('[role="menu"]')) return state.menu ? entry : null
      return null
    },
  }

  openSettingsSection({ document, navLabel: 'WorkBuddy', clock })
  clock.tick()
  expect(clicks).toEqual(['trigger', 'menu-entry'])
  clock.tick()
  expect(clicks).toEqual(['trigger', 'menu-entry', 'row'])
  expect(clock.pending()).toBe(0)
})

it('stops retrying when the panel never appears', () => {
  const clicks: string[] = []
  const clock = fakeClock()
  const trigger = fakeElement('trigger', clicks, { 'aria-expanded': 'false' })
  const document = { querySelector: (selector: string) => selector === '[data-slot="sidebar.settings"] button' ? trigger : null }

  openSettingsSection({ document, navLabel: 'WorkBuddy', clock, attempts: 3 })
  for (let round = 0; round < 5; round += 1) clock.tick()
  expect(clicks).toEqual(['trigger'])
  expect(clock.pending()).toBe(0)
})
