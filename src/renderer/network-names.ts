import type { Parameters } from './part-defaults.ts'

// Electrical labels use the entire trimmed name. A wire's display name never connects it.
export function netLabelName(parameters?: Parameters): string | undefined {
  const value = parameters?.net_name?.value
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

export function networkName(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\r\n\t]/g, ' ')
    .trim()
    .slice(0, 120)
}

export function networkNames(values: unknown[]): string[] {
  return [...new Set(values.map(networkName).filter(Boolean))].sort()
}
