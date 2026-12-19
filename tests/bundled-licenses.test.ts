import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'

test('packaging preserves the renderer licenses and embedded source notices', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'chipblocks-notices-'))
  try {
    execFileSync(process.execPath, [resolve('scripts/bundled-licenses.mjs')], { cwd })
    const text = readFileSync(join(cwd, 'build/BUNDLED-LICENSES.txt'), 'utf8')
    for (const file of [
      'react/LICENSE',
      '@xyflow/react/LICENSE',
      'yaml/LICENSE',
      'mathjs/LICENSE',
      'mathjs/NOTICE',
      'decimal.js/LICENCE.md',
      'escape-latex/LICENSE.md',
    ]) {
      expect(text).toContain(readFileSync(join('node_modules', file), 'utf8'))
    }
    expect(text).toContain('Jim Palmer')
    expect(text).toContain('Copyright 2019 David Bau')
    expect(text).toContain('Copyright (C) 2010 by Johannes Baagøe')
    expect(text).not.toMatch(
      /===== (electron-builder|glob|path-scurry|@isaacs\/nonrecursive-glob-match)@/,
    )
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
