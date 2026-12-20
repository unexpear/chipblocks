import { useState } from 'react'
import { electricalPortProblem } from './block-electrical-test.ts'
import { BLOCK_TEST_MAX_COUNT, readElectricalTests } from './block-persistence.ts'
import type { BlockData, BlockElectricalTest } from './blocks.ts'

type TestBlock = { id: string; label: string; block: BlockData }

type Props = {
  blocks: TestBlock[]
  ambientC: number
  onChange: (blockId: string, tests: BlockElectricalTest[]) => void
  onRun: (id: string, block: BlockData, test: BlockElectricalTest) => void
}

function Fixture({
  target,
  ambientC,
  onChange,
  onRun,
}: Omit<Props, 'blocks'> & { target: TestBlock }) {
  const { block, id } = target
  const tests = block.electricalTests ?? []
  const [error, setError] = useState('')
  const [kind, setKind] = useState<BlockElectricalTest['run']['kind']>('dc')
  const pin = (key: string, index: number) =>
    block.ports.find((p) => p.id === key)?.id ?? block.ports[index]?.id
  const portPicker = (name: string, label: string, initial: string | undefined) => (
    <label>
      {label}
      <select name={name} defaultValue={initial} required>
        {block.ports.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name || p.label} ({p.id})
          </option>
        ))}
      </select>
    </label>
  )
  function create(form: HTMLFormElement) {
    const fields = new FormData(form)
    const value = (key: string) => String(fields.get(key) ?? '').trim()
    const number = (key: string) => (value(key) ? Number(value(key)) : Number.NaN)
    const run =
      kind === 'dc'
        ? { kind }
        : kind === 'ac'
          ? { kind, frequencyHz: number('frequency') }
          : { kind, sampleS: number('sample'), stepS: number('step') }
    if (tests.length >= BLOCK_TEST_MAX_COUNT) {
      setError('Remove a check before saving another one on this block.')
      return
    }
    if (new Set([value('input'), value('output'), value('ground')]).size < 3) {
      setError('Choose three different pins for input, output and ground.')
      return
    }
    const [test] =
      readElectricalTests([
        {
          version: 1,
          id: crypto.randomUUID(),
          name: value('name'),
          run,
          ambientC,
          input: value('input'),
          output: value('output'),
          ground: value('ground'),
          driveV: number('drive'),
          loadOhms: number('load'),
          expected: number('expected'),
          tolerance: number('tolerance'),
          reference: value('reference'),
        },
      ]) ?? []
    if (!test) {
      setError(
        kind === 'transient'
          ? 'Check the fields. Sample time must be a positive whole number of time steps.'
          : 'Enter a name and reference, a positive load and frequency, and a nonnegative tolerance.',
      )
      return
    }
    const problem = electricalPortProblem(block, test)
    if (problem) {
      setError(problem)
      return
    }
    setError('')
    onChange(id, [...tests, test])
  }
  return (
    <>
      {tests.map((test) => (
        <fieldset key={test.id}>
          <legend>{test.name}</legend>
          <span>
            {test.input} → {test.output}, ground {test.ground} · {test.driveV} V · {test.loadOhms} Ω
            · {test.ambientC} °C
          </span>
          <span>
            {test.run.kind === 'ac'
              ? `Gain at ${test.run.frequencyHz} Hz`
              : test.run.kind === 'transient'
                ? `Voltage at ${test.run.sampleS} s (step ${test.run.stepS} s)`
                : 'DC voltage'}{' '}
            · {test.expected} ± {test.tolerance} {test.run.kind === 'ac' ? 'V/V' : 'V'}
          </span>
          <span>{test.reference}</span>
          <div>
            <button type="button" onClick={() => onRun(id, block, test)}>
              Run block check {test.name}
            </button>{' '}
            <button
              type="button"
              onClick={() =>
                onChange(
                  id,
                  tests.filter((item) => item.id !== test.id),
                )
              }
            >
              Remove block check {test.name}
            </button>
          </div>
        </fieldset>
      ))}
      {block.ports.length < 3 ? (
        <p>This fixture needs separate input, output and ground pins.</p>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            create(event.currentTarget)
          }}
        >
          <fieldset>
            <legend>New block check</legend>
            <p>
              Test this block by itself with an ideal voltage source and a resistor from output to
              ground. Other pins stay open. The check keeps the current ambient temperature (
              {ambientC} °C).
            </p>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 150px),1fr))',
                gap: 8,
              }}
            >
              <label>
                Check name
                <input name="name" required maxLength={4096} />
              </label>
              <label>
                Block analysis
                <select
                  value={kind}
                  onChange={(event) =>
                    setKind(event.target.value as BlockElectricalTest['run']['kind'])
                  }
                >
                  <option value="dc">DC voltage</option>
                  <option value="ac">Frequency response</option>
                  <option value="transient">Time response</option>
                </select>
              </label>
              {portPicker('input', 'Input pin', pin('in', 0))}
              {portPicker('output', 'Output pin', pin('out', 1))}
              {portPicker('ground', 'Ground pin', pin('gnd', 2))}
              <label>
                {kind === 'ac' ? 'DC bias (V)' : 'Source (V)'}
                <input name="drive" type="number" step="any" defaultValue="0" required />
              </label>
              <label>
                Load (Ω)
                <input name="load" type="number" step="any" defaultValue="1000000" required />
              </label>
              {kind === 'ac' ? (
                <label>
                  Frequency (Hz)
                  <input name="frequency" type="number" step="any" defaultValue="1000" required />
                </label>
              ) : null}
              {kind === 'transient' ? (
                <>
                  <label>
                    Time step (s)
                    <input name="step" type="number" step="any" defaultValue="0.00001" required />
                  </label>
                  <label>
                    Sample time (s)
                    <input name="sample" type="number" step="any" defaultValue="0.001" required />
                  </label>
                </>
              ) : null}
              <label>
                Expected value
                <input name="expected" type="number" step="any" required />
              </label>
              <label>
                Absolute tolerance
                <input
                  name="tolerance"
                  type="number"
                  step="any"
                  min="0"
                  defaultValue="0.001"
                  required
                />
              </label>
            </div>
            <span>
              {kind === 'ac'
                ? 'Compare amplitude gain in V/V.'
                : 'Compare output voltage in volts.'}
            </span>
            <label>
              Reference or formula
              <input name="reference" maxLength={4096} required />
            </label>
            {error ? <p role="alert">{error}</p> : null}
            <button type="submit">Save with block</button>
            <span>
              Save the project to keep this copy. Use “Save as custom part” on the block to reuse it
              in another project.
            </span>
          </fieldset>
        </form>
      )}
    </>
  )
}

export function BlockElectricalChecks({ blocks, ...props }: Props) {
  const [chosen, setChosen] = useState('')
  const target =
    blocks.find((block) => block.id === chosen) ??
    blocks.find((b) => b.block.electricalTests?.length) ??
    blocks[0]
  if (!target) return null
  return (
    <details data-testid="block-electrical-checks">
      <summary>Electrical checks on a block</summary>
      <label>
        Test block
        <select value={target.id} onChange={(e) => setChosen(e.target.value)}>
          {blocks.map((b) => (
            <option key={b.id} value={b.id}>
              {b.label} ({b.id}) · {b.block.electricalTests?.length ?? 0} checks
            </option>
          ))}
        </select>
      </label>
      <Fixture key={target.id} target={target} {...props} />
    </details>
  )
}
