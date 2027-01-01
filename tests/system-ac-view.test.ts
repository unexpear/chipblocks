/** @vitest-environment jsdom */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
import { SystemAcView } from '../src/renderer/system-ac-view.tsx'
import { demoSystem } from '../src/renderer/system-demo.ts'

test('AC probes show pin order and discard the plot and CSV after probe or design edits', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    const design = demoSystem()
    const pin = design.boards[1]?.connectors[0]?.pins[0],
      lead = design.cables[0]
    if (!pin || !lead) throw new Error('Missing example pin')
    pin.id = 'opaque-identifier'
    lead.to.pinId = pin.id
    act(() => root.render(createElement(SystemAcView, { design })))
    const [, positive, negative] = Array.from(host.querySelectorAll('select'))
    const run = host.querySelector<HTMLButtonElement>('[data-testid=system-ac-run]')
    if (!positive || !negative || !run) throw new Error('Missing AC controls')
    expect(positive.selectedOptions[0]?.textContent).toContain('· 1 +5 V')
    expect(host.textContent).not.toContain('opaque-identifier')
    expect(host.textContent).toContain('Download CSV')
    act(() => {
      positive.value = negative.value
      positive.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(run.disabled).toBe(true)
    expect(host.textContent).not.toContain('Download CSV')
    expect(host.querySelector('[data-testid=system-ac-result]')).toBeNull()
    act(() => {
      positive.selectedIndex = 0
      positive.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.textContent).not.toContain('Download CSV')
    act(() => run.click())
    expect(host.textContent).toContain('Download CSV')
    act(() => root.render(createElement(SystemAcView, { design: { ...design, cables: [] } })))
    expect(host.textContent).not.toContain('Download CSV')
    expect(run.disabled).toBe(true)
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
