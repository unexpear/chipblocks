/** @vitest-environment jsdom */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ProjectBrowser } from '../src/renderer/project-browser.tsx'
import { listRecentProjects, recordRecentProject } from '../src/renderer/recent-projects.ts'

const remembered = { path: '/recent.chipblocks', name: 'Recent', savedAt: 3 }
const discovered = { path: '/scan.chipblocks', name: 'Scanned', savedAt: 1 }
let root: Root
let container: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  recordRecentProject(remembered)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

async function show(active: boolean) {
  await act(async () => {
    root.render(createElement(ProjectBrowser, { active, onCreate: vi.fn() }))
  })
}

async function click(selector: string) {
  const button = container.querySelector<HTMLButtonElement>(selector)
  if (!button) throw new Error(`Missing button ${selector}`)
  await act(async () => button.click())
}

const projects = 'button[aria-label^="My Projects"]'
const firstRow = '.launcher-row button'

test('scans only when My Projects is shown and picks up saves from another tab', async () => {
  const scanProjects = vi.fn(async () => [discovered])
  vi.stubGlobal('chipblocks', { scanProjects, openCircuitDialog: vi.fn() })
  await show(true)
  expect(scanProjects).not.toHaveBeenCalled()
  await click(projects)
  expect(container.textContent).toContain(discovered.path)
  await show(false)
  recordRecentProject({ name: 'Other', path: '/other.chipblocks', savedAt: 4 })
  await show(true)
  expect(scanProjects).toHaveBeenCalledTimes(2)
  expect(container.textContent).toContain('/other.chipblocks')
})

test('unreadable projects stay listed and a missing file removes only its own row', async () => {
  const readCircuitFile = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, kind: 'unreadable', reason: 'Permission denied' })
    .mockResolvedValueOnce({ ok: false, kind: 'unreadable', missing: true })
  vi.stubGlobal('chipblocks', {
    scanProjects: async () => [discovered],
    openCircuitDialog: vi.fn(),
    readCircuitFile,
  })
  await show(true)
  await click(projects)
  await click(firstRow)
  expect(container.textContent).toContain('Permission denied')
  expect(listRecentProjects()).toEqual([remembered])
  expect(container.textContent).toContain(remembered.path)
  await click(firstRow)
  expect(listRecentProjects()).toEqual([])
  expect(container.textContent).not.toContain(remembered.path)
  expect(container.textContent).toContain(discovered.path)
})
