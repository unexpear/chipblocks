/**
 * One engineering-notation formatter for every electrical quantity (Sprint 19
 * S19-v3-35). Scales a value to the right SI prefix in ×1000 ("engineering")
 * steps — the way electronics is read — and shows ~3 significant figures.
 * Replaces the per-quantity formatters (current / voltage / resistance / power,
 * including the redundant pairs that did the same unit at different scales).
 *
 * Prefix ladder T … f (the electronics-relevant span; SI has 24 prefixes total,
 * but circuits only use the ×1000 steps): T G M k (base) m µ n p f.
 */

type EngOptions = {
  /** Significant figures to show (default 3). */
  sigFigs?: number
  /** Keep the sign (default false → magnitude). Used for node potentials. */
  signed?: boolean
}

const PREFIXES: { factor: number; symbol: string }[] = [
  { factor: 1e12, symbol: 'T' },
  { factor: 1e9, symbol: 'G' },
  { factor: 1e6, symbol: 'M' },
  { factor: 1e3, symbol: 'k' },
  { factor: 1, symbol: '' },
  { factor: 1e-3, symbol: 'm' },
  { factor: 1e-6, symbol: 'µ' },
  { factor: 1e-9, symbol: 'n' },
  { factor: 1e-12, symbol: 'p' },
  { factor: 1e-15, symbol: 'f' },
]

/** Preserve the full stored decimal for part ordering and BOM grouping. Scaling
 * in floating point can merge adjacent values or introduce spurious digits. */
export function formatNominal(value: number, unit: string): string {
  const magnitude = Math.abs(value)
  const prefix = PREFIXES.find((p) => magnitude >= p.factor)
  if (!prefix || magnitude >= 1e15) return `${value} ${unit}`
  const [coefficient, exponent] = magnitude.toExponential().split('e')
  const digits = (coefficient ?? '').replace('.', '')
  const point = 1 + Number(exponent) - Math.log10(prefix.factor)
  const whole = digits.slice(0, point).padEnd(point, '0')
  const fraction = digits.slice(point)
  return `${value < 0 ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''} ${prefix.symbol}${unit}`
}

/**
 * Format a value with the right engineering prefix + unit, e.g.
 * formatEng(0.0149, 'A') → "14.9 mA", formatEng(4700, 'Ω') → "4.70 kΩ".
 * Below the smallest prefix (or exactly 0) it returns "0 <unit>".
 */
export function formatEng(value: number, unit: string, options?: EngOptions): string {
  // A non-finite value isn't a measurement — show it AS non-finite, with no spurious
  // prefix, instead of letting it fall through to "NaN fV" / "Infinity TV".
  if (!Number.isFinite(value)) {
    const sign = options?.signed && value < 0 ? '-' : ''
    return `${sign}${Number.isNaN(value) ? 'NaN' : '∞'} ${unit}`
  }
  const sigFigs = options?.sigFigs ?? 3
  const magnitude = Math.abs(value)

  const smallest = PREFIXES[PREFIXES.length - 1]
  if (magnitude === 0 || smallest === undefined || magnitude < smallest.factor) {
    return `0 ${unit}`
  }

  let prefix = PREFIXES.find((p) => magnitude >= p.factor) ?? smallest
  const decimalsFor = (m: number) => Math.max(0, sigFigs - 1 - Math.floor(Math.log10(m)))
  let mantissa = magnitude / prefix.factor
  // Rounding to sig figs can push the mantissa up to 1000 (e.g. 999.6 → "1000"); roll to the
  // next-larger prefix so it reads 1.00 k, not 1000. Carry the ROUNDED value into the new band
  // (rounded/1000 = 1.00, not the raw 0.9996 which would print "1.000"). No-op at the top (T).
  const rounded = Number(mantissa.toFixed(decimalsFor(mantissa)))
  const stepUp = PREFIXES[PREFIXES.indexOf(prefix) - 1]
  if (rounded >= 1000 && stepUp !== undefined) {
    prefix = stepUp
    mantissa = rounded / 1000
  }
  const sign = options?.signed && value < 0 ? '-' : ''
  return `${sign}${mantissa.toFixed(decimalsFor(mantissa))} ${prefix.symbol}${unit}`
}
