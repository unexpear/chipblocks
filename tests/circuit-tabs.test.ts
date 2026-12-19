import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { CircuitTabs } from '../electron/circuit-tabs.ts'

function save(tabs: CircuitTabs, saveAs = false) {
  const request = tabs.requestSave(saveAs)
  if (!request) throw new Error('No project selected')
  return request
}

function open(tabs: CircuitTabs, path: string) {
  const id = tabs.open(path)
  if (!id) throw new Error('Unexpected file conflict')
  return id
}

const unexpectedDialog = async () => {
  throw new Error('Unexpected save dialog')
}

describe('project tabs own their save destinations', () => {
  test('new tabs ask, loaded tabs reuse their own file, and Save As follows only its tab', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chipblocks-projects-'))
    try {
      const project = join(dir, 'original.chipblocks')
      const second = join(dir, 'second.chipblocks')
      const copy = join(dir, 'copy.chipblocks')
      const tabs = new CircuitTabs()
      const id = open(tabs, project)
      tabs.select(id)
      await tabs.save(save(tabs), 'first', unexpectedDialog)
      tabs.select('new')
      const choose = vi.fn(async () => second)
      await tabs.save(save(tabs), 'second', choose)
      expect(choose).toHaveBeenCalledWith('circuit.chipblocks')
      tabs.select(id)
      await tabs.save(save(tabs, true), 'copy', async (suggested) => {
        expect(suggested).toBe(project)
        return copy
      })
      tabs.select('new')
      await tabs.save(save(tabs), 'second edited', unexpectedDialog)
      tabs.select(id)
      await tabs.save(save(tabs), 'copy edited', unexpectedDialog)
      expect(await readFile(project, 'utf8')).toBe('first')
      expect(await readFile(second, 'utf8')).toBe('second edited')
      expect(await readFile(copy, 'utf8')).toBe('copy edited')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('hidden, closed and stale tabs cannot write, and a path passed as a tab ID has no authority', async () => {
    const tabs = new CircuitTabs()
    const write = vi.fn(async () => {})
    const id = open(tabs, 'saved.chipblocks')
    tabs.select(id)
    const hidden = save(tabs)
    tabs.select('other')
    expect((await tabs.save(hidden, '', unexpectedDialog, write)).ok).toBe(false)
    const other = save(tabs)
    tabs.select(null)
    expect(tabs.requestSave(false)).toBeUndefined()
    expect((await tabs.save(other, '', unexpectedDialog, write)).ok).toBe(false)
    tabs.close(id)
    for (const unknown of [id, '/tmp/unselected.chipblocks']) {
      tabs.select(unknown)
      expect(tabs.active?.path).toBeNull()
      const result = await tabs.save(save(tabs), '', async () => undefined, write)
      expect(result.cancelled).toBe(true)
    }
    expect(write).not.toHaveBeenCalled()
  })

  test('cancelled and failed Save As leave the original target intact', async () => {
    const tabs = new CircuitTabs()
    const id = open(tabs, 'before.chipblocks')
    tabs.select(id)
    const choose = async () => 'after.chipblocks'
    const fail = async () => {
      throw new Error('disk full')
    }
    const cancelled = await tabs.save(save(tabs, true), '', async () => undefined, fail)
    expect(cancelled.cancelled).toBe(true)
    await expect(tabs.save(save(tabs, true), '', choose, fail)).rejects.toThrow('disk full')
    const write = vi.fn(async () => {})
    await tabs.save(save(tabs), 'retry', unexpectedDialog, write)
    expect(write).toHaveBeenCalledWith('before.chipblocks', 'retry')
  })

  test('a late save cannot retarget a replacement design or another tab', async () => {
    const tabs = new CircuitTabs()
    const id = open(tabs, 'first.chipblocks')
    const second = open(tabs, 'second.chipblocks')
    tabs.select(id)
    const duringWrite = async () => {
      expect((await tabs.save(save(tabs), '', unexpectedDialog, unexpectedDialog)).ok).toBe(false)
      tabs.replace(id, 'replacement.chipblocks')
      tabs.select(second)
    }
    await tabs.save(save(tabs, true), '', async () => 'copy.chipblocks', duringWrite)
    expect(tabs.active?.path).toBe('second.chipblocks')
    tabs.select(id)
    expect(tabs.active?.path).toBe('replacement.chipblocks')
    tabs.select(second)
    tabs.replace(id, null)
    expect(tabs.active?.path).toBe('second.chipblocks')
    tabs.select(id)
    expect(tabs.active?.path).toBeNull()
  })

  test('a tab closed while choosing a destination writes nothing', async () => {
    const tabs = new CircuitTabs()
    tabs.select('temporary')
    const write = vi.fn(async () => {})
    await tabs.save(
      save(tabs),
      '',
      async () => {
        tabs.close('temporary')
        return 'closed.chipblocks'
      },
      write,
    )
    expect(write).not.toHaveBeenCalled()
    expect(tabs.active).toBeUndefined()
  })
})

describe('protecting the design and its destination across asynchronous file operations', () => {
  test('a save reply for an earlier design cannot overwrite another file now in the same tab', async () => {
    const tabs = new CircuitTabs()
    const id = open(tabs, 'before.chipblocks')
    tabs.select(id)
    const stale = save(tabs)
    const write = vi.fn(async () => {})
    expect(tabs.replace(id, 'after.chipblocks')).toBe(true)
    expect((await tabs.save(stale, 'before', unexpectedDialog, write)).ok).toBe(false)
    expect(write).not.toHaveBeenCalled()
    await tabs.save(save(tabs), 'after', unexpectedDialog, write)
    expect(write).toHaveBeenCalledWith('after.chipblocks', 'after')
  })

  test('reopening selects the existing project and blocks Open and Save As in another tab', async () => {
    const tabs = new CircuitTabs()
    const first = open(tabs, 'first.chipblocks')
    const second = open(tabs, 'second.chipblocks')
    tabs.select(second)
    const same = 'folder/../first.chipblocks'
    expect(tabs.open(same)).toBe(first)
    expect(tabs.replace(second, same)).toBe(false)
    const write = vi.fn(async () => {})
    const refused = await tabs.save(save(tabs, true), 'other', async () => same, write)
    expect(refused.ok).toBe(false)
    expect(refused.reason).toMatch(/another tab/)
    expect(write).not.toHaveBeenCalled()
    expect(tabs.active?.path).toBe('second.chipblocks')
    tabs.close(first)
    expect(tabs.replace(second, same)).toBe(true)
  })

  test('a new destination stays reserved while writing, even after closing its tab', async () => {
    const tabs = new CircuitTabs()
    tabs.select('new')
    const destination = 'copy.chipblocks'
    const whileWriting = async () => {
      tabs.close('new')
      tabs.select('other')
      expect(tabs.open(destination)).toBeNull()
      expect(tabs.replace('other', destination)).toBe(false)
      const result = await tabs.save(save(tabs), '', async () => destination, unexpectedDialog)
      expect(result.ok).toBe(false)
    }
    await tabs.save(save(tabs), 'copy', async () => destination, whileWriting)
    expect(tabs.replace('other', destination)).toBe(true)
  })

  test('a failed write releases the destination, and Save As invalidates the old request', async () => {
    const tabs = new CircuitTabs()
    const id = open(tabs, 'first.chipblocks')
    tabs.select(id)
    const original = save(tabs)
    const choose = async () => 'copy.chipblocks'
    await expect(
      tabs.save(save(tabs, true), '', choose, async () => {
        throw new Error('disk full')
      }),
    ).rejects.toThrow('disk full')
    const write = vi.fn(async () => {})
    expect((await tabs.save(save(tabs, true), 'copy', choose, write)).ok).toBe(true)
    expect((await tabs.save(original, 'stale', unexpectedDialog, write)).ok).toBe(false)
    expect(write).toHaveBeenCalledTimes(1)
    expect(tabs.open('copy.chipblocks')).toBe(id)
    expect(tabs.open('first.chipblocks')).not.toBe(id)
  })
})
