/** @vitest-environment jsdom */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { BLOCK_TEST_MAX_COUNT } from '../src/renderer/block-persistence.ts'
import type { BlockData, BlockTestCase } from '../src/renderer/blocks.ts'
import { NAND2_BLOCK } from '../src/renderer/builtin-blocks.ts'
import { TraceInspector } from '../src/renderer/trace-inspector.tsx'

const vector: BlockTestCase = {
  id: 'both-high',
  name: 'Both high',
  cycles: 1,
  inputs: { a: 1, b: 1 },
  expected: { out: [0] },
}
const gate = { ...NAND2_BLOCK, tests: [vector] }
let root: Root
let host: HTMLDivElement
const update = vi.fn()

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  update.mockClear()
  host = document.createElement('div')
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

function render(block: BlockData) {
  act(() =>
    root.render(
      createElement(TraceInspector, {
        blocks: [{ id: 'gate', label: 'NAND', block }],
        onClose: () => {},
        onTestsChange: update,
      }),
    ),
  )
}

function button(name: string) {
  const match = [...host.querySelectorAll('button')].find((node) => node.textContent === name)
  if (!match) throw new Error(`Missing button ${name}`)
  return match
}

test('preserves results on unrelated rerenders and clears them when the same gate gets a conflicting port', () => {
  render(gate)
  act(() => button('Run saved tests').click())
  render(gate)
  expect(host.textContent).toContain('PASS')

  render({
    ...gate,
    ports: gate.ports.map((port) =>
      port.id === 'a' ? { ...port, direction: 'input', drive: 'push_pull' } : port,
    ),
  })
  expect(host.textContent).not.toContain('PASS')
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Direction conflicts')
  expect(button('Run saved tests').disabled).toBe(true)
  expect(button('Save current vector').disabled).toBe(true)
})

test('a changed expectation cannot inherit a pass from a test with the same id', () => {
  render(gate)
  act(() => button('Run saved tests').click())
  expect(host.textContent).toContain('PASS')
  render({ ...gate, tests: [{ ...vector, expected: { out: [1] } }] })
  expect(host.textContent).not.toContain('PASS')
  act(() => button('Run saved tests').click())
  expect(host.textContent).toContain('FAIL')
})

test('an output redeclared as an input blocks Trace even with no drive type set', () => {
  render(gate)
  act(() => button('Run saved tests').click())
  expect(host.textContent).toContain('PASS')
  render({
    ...gate,
    ports: gate.ports.map((p) => (p.id === 'out' ? { ...p, direction: 'input' } : p)),
  })
  expect(host.textContent).not.toContain('PASS')
  expect(button('Run saved tests').disabled).toBe(true)
  expect(button('Save current vector').disabled).toBe(true)
})

test('prevents creating an unsaveable block when its test list is full', () => {
  const tests = Array.from({ length: BLOCK_TEST_MAX_COUNT }, (_, index) => ({
    ...vector,
    id: String(index),
  }))
  render({ ...gate, tests })
  expect(button('Save current vector').disabled).toBe(true)
  expect(host.textContent).toContain(`limit of ${BLOCK_TEST_MAX_COUNT} tests`)
  act(() => button('Save current vector').click())
  expect(update).not.toHaveBeenCalled()
  act(() => button('Delete').click())
  expect(update).toHaveBeenCalledWith('gate', tests.slice(1))
  render({ ...gate, tests: tests.slice(1) })
  expect(button('Save current vector').disabled).toBe(false)
})
