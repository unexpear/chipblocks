import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { errorCode, writeFileAtomic } from '../electron/atomic-write.ts'
import { CircuitTabs, readProject } from '../electron/circuit-tabs.ts'
import { acquireFileLock } from '../electron/home-lock.ts'

function save(tabs: CircuitTabs, saveAs = false) {
  const request = tabs.requestSave(saveAs)
  if (!request) throw new Error('No project selected')
  return request
}

function file(path: string, text = '') {
  return { path, bytes: Buffer.from(text) }
}

function open(tabs: CircuitTabs, path: string, text = '') {
  const id = tabs.open(file(path, text))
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
      await writeFile(project, 'opened')
      const id = open(tabs, project, 'opened')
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
    expect(write).toHaveBeenCalledWith('before.chipblocks', 'retry', {
      rename: expect.any(Function),
    })
  })

  test('a late save cannot retarget a replacement design or another tab', async () => {
    const tabs = new CircuitTabs()
    const id = open(tabs, 'first.chipblocks')
    const second = open(tabs, 'second.chipblocks')
    tabs.select(id)
    const duringWrite = async () => {
      expect((await tabs.save(save(tabs), '', unexpectedDialog, unexpectedDialog)).ok).toBe(false)
      tabs.replace(id, file('replacement.chipblocks'))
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
  test('exports require a complete active canvas, including the gap before a new draw starts', () => {
    const tabs = new CircuitTabs()
    expect(tabs.canExport).toBe(false)
    tabs.select('canvas')
    expect(tabs.canExport).toBe(true)
    const ticket = tabs.proposeReplacement(file('large.chipblocks'))
    if (!ticket) throw new Error('Expected an Open')
    expect(tabs.acceptReplacement(ticket)).toBe(true)
    expect(tabs.canExport).toBe(false)
    tabs.setDrawing('canvas', true)
    tabs.select('other')
    expect(tabs.canExport).toBe(true)
    tabs.select('canvas')
    tabs.finishOpen(ticket, false)
    expect(tabs.canExport).toBe(false)
    tabs.setDrawing('canvas', false)
    expect(tabs.canExport).toBe(true)
  })

  test('a refused import preserves the file binding until a decoded replacement is accepted', () => {
    const tabs = new CircuitTabs()
    const id = open(tabs, 'original.chipblocks', 'old')
    tabs.select(id)
    const original = save(tabs)
    const refused = tabs.proposeReplacement(null)
    if (!refused) throw new Error('Expected an import')
    expect(save(tabs)).toEqual(original)
    expect(tabs.active?.path).toBe('original.chipblocks')
    const accepted = tabs.proposeReplacement(null)
    if (!accepted) throw new Error('Expected a second import')
    expect(tabs.acceptReplacement(refused)).toBe(false)
    expect(tabs.acceptReplacement(accepted)).toBe(true)
    expect(tabs.active?.path).toBeNull()
    expect(save(tabs).designId).not.toBe(original.designId)
    expect(tabs.acceptReplacement(accepted)).toBe(false)
  })

  test('late file deliveries cannot cross tabs or interrupt a draw or save', async () => {
    const tabs = new CircuitTabs()
    const first = open(tabs, 'original.chipblocks')
    tabs.select(first)
    const request = tabs.proposeReplacement(file('next.chipblocks'))
    if (!request) throw new Error('Expected a replacement')
    tabs.select('other')
    expect(tabs.acceptReplacement(request)).toBe(false)
    tabs.setDrawing(first, true)
    expect(tabs.canReplace).toBe(true)
    tabs.select(first)
    expect(tabs.canReplace).toBe(false)
    expect(tabs.proposeReplacement(null)).toBeUndefined()
    expect(tabs.acceptReplacement(request)).toBe(false)
    tabs.setDrawing(first, false)
    await tabs.save(save(tabs), 'saved', unexpectedDialog, async () => {
      expect(tabs.canReplace).toBe(false)
      expect(tabs.proposeReplacement(null)).toBeUndefined()
      expect(tabs.acceptReplacement(request)).toBe(false)
    })
    expect(tabs.active?.path).toBe('original.chipblocks')
    expect(tabs.canReplace).toBe(true)
    expect(tabs.acceptReplacement(request)).toBe(true)
    expect(tabs.active?.path).toBe('next.chipblocks')
  })

  test('an open ticket cannot claim a destination another tab opened during decoding', () => {
    const tabs = new CircuitTabs()
    tabs.select('current')
    const request = tabs.proposeReplacement(file('other.chipblocks'))
    if (!request) throw new Error('Expected a replacement')
    open(tabs, 'other.chipblocks')
    expect(tabs.acceptReplacement(request)).toBe(false)
    expect(tabs.active?.path).toBeNull()
  })

  test('Stop restores the previous file and its disk check, even after switching tabs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chipblocks-stopped-'))
    try {
      const original = join(dir, 'original.chipblocks')
      const other = join(dir, 'large.chipblocks')
      await writeFile(original, 'original')
      await writeFile(other, 'large')
      const tabs = new CircuitTabs()
      const id = open(tabs, original, 'original')
      tabs.select(id)
      const request = tabs.proposeReplacement(file(other, 'large'))
      if (!request) throw new Error('Expected Open')
      expect(tabs.acceptReplacement(request)).toBe(true)
      const stale = save(tabs)
      expect((await tabs.save(stale, 'partial', unexpectedDialog)).ok).toBe(false)
      tabs.select('second')
      expect(tabs.open(file(original))).toBeNull()
      expect((await tabs.save(save(tabs, true), 'second', async () => original)).ok).toBe(false)
      tabs.finishOpen(request, true)
      tabs.select(id)
      expect(tabs.active?.path).toBe(original)
      expect((await tabs.save(stale, 'late', unexpectedDialog)).ok).toBe(false)
      await writeFile(original, 'external')
      expect((await tabs.save(save(tabs), 'edited', unexpectedDialog)).ok).toBe(false)
      expect(await readFile(original, 'utf8')).toBe('external')
      expect(await readFile(other, 'utf8')).toBe('large')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('a completed Open releases the previous path and ignores a delayed Stop', () => {
    const tabs = new CircuitTabs()
    const id = open(tabs, 'original.chipblocks')
    tabs.select(id)
    const request = tabs.proposeReplacement(file('large.chipblocks'))
    if (!request) throw new Error('Expected Open')
    expect(tabs.acceptReplacement(request)).toBe(true)
    expect(tabs.canReplace).toBe(false)
    tabs.finishOpen(request, false)
    tabs.finishOpen(request, true)
    expect(tabs.active?.path).toBe('large.chipblocks')
    expect(tabs.canReplace).toBe(true)
    expect(open(tabs, 'original.chipblocks')).not.toBe(id)
  })

  test('a save reply for an earlier design cannot overwrite another file now in the same tab', async () => {
    const tabs = new CircuitTabs()
    const id = open(tabs, 'before.chipblocks')
    tabs.select(id)
    const stale = save(tabs)
    const write = vi.fn(async () => {})
    expect(tabs.replace(id, file('after.chipblocks'))).toBe(true)
    expect((await tabs.save(stale, 'before', unexpectedDialog, write)).ok).toBe(false)
    expect(write).not.toHaveBeenCalled()
    await tabs.save(save(tabs), 'after', unexpectedDialog, write)
    expect(write).toHaveBeenCalledWith('after.chipblocks', 'after', {
      rename: expect.any(Function),
    })
  })

  test('reopening selects the existing project and blocks Open and Save As in another tab', async () => {
    const tabs = new CircuitTabs()
    const first = open(tabs, 'first.chipblocks')
    const second = open(tabs, 'second.chipblocks')
    tabs.select(second)
    const same = 'folder/../first.chipblocks'
    expect(tabs.open(file(same))).toBe(first)
    expect(tabs.replace(second, file(same))).toBe(false)
    const write = vi.fn(async () => {})
    const refused = await tabs.save(save(tabs, true), 'other', async () => same, write)
    expect(refused.ok).toBe(false)
    expect(refused.reason).toMatch(/another tab/)
    expect(write).not.toHaveBeenCalled()
    expect(tabs.active?.path).toBe('second.chipblocks')
    tabs.close(first)
    expect(tabs.replace(second, file(same))).toBe(true)
  })

  test('a new destination stays reserved while writing, even after closing its tab', async () => {
    const tabs = new CircuitTabs()
    tabs.select('new')
    const destination = 'copy.chipblocks'
    const whileWriting = async () => {
      tabs.close('new')
      tabs.select('other')
      expect(tabs.saving).toBe(true)
      expect(tabs.open(file(destination))).toBeNull()
      expect(tabs.replace('other', file(destination))).toBe(false)
      const result = await tabs.save(save(tabs), '', async () => destination, unexpectedDialog)
      expect(result.ok).toBe(false)
    }
    await tabs.save(save(tabs), 'copy', async () => destination, whileWriting)
    expect(tabs.saving).toBe(false)
    expect(tabs.replace('other', file(destination))).toBe(true)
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
    expect(tabs.open(file('copy.chipblocks'))).toBe(id)
    expect(tabs.open(file('first.chipblocks'))).not.toBe(id)
  })
})

describe('changes made outside ChipBlocks', () => {
  const timestamp = new Date('2020-01-01T00:00:00Z')

  async function withProject(run: (tabs: CircuitTabs, path: string) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), 'chipblocks-outside-edit-'))
    try {
      const path = join(dir, 'original.chipblocks')
      const tabs = new CircuitTabs()
      await writeFile(path, 'original')
      await utimes(path, timestamp, timestamp)
      tabs.select(open(tabs, path, 'original'))
      await run(tabs, path)
      expect((await readdir(dir)).filter((name) => /\.(tmp|lock)$/.test(name))).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  test('folder links cannot bypass ownership, rollback reservations or outside edits', async () => {
    await withProject(async (tabs, path) => {
      const linked = join(dirname(path), 'shortcut')
      await symlink(dirname(path), linked, process.platform === 'win32' ? 'junction' : 'dir')
      const alias = join(linked, basename(path))
      const first = tabs.active?.id
      if (!first) throw new Error('Expected the original tab')
      const project = await readProject(alias)
      expect(tabs.open(project)).toBe(first)
      tabs.select('other')
      expect(tabs.proposeReplacement(project)).toBeUndefined()
      expect(tabs.replace('other', project)).toBe(false)
      const overwrite = () => tabs.save(save(tabs, true), 'overwrite', async () => alias)
      expect((await overwrite()).reason).toMatch(/another tab/)
      tabs.select(first)
      const ticket = tabs.proposeReplacement(file('new.chipblocks'))
      if (!ticket) throw new Error('Expected an Open')
      expect(tabs.acceptReplacement(ticket)).toBe(true)
      expect(tabs.open(project)).toBeNull()
      tabs.finishOpen(ticket, true)
      await writeFile(path, 'external')
      expect((await overwrite()).reason).toMatch(/changed on disk/)
      expect(await readFile(path, 'utf8')).toBe('external')
    })
  })

  test('a new name in a linked directory is reserved by its real parent before it exists', async () => {
    await withProject(async (tabs, path) => {
      const linked = join(dirname(path), 'shortcut')
      await symlink(dirname(path), linked, process.platform === 'win32' ? 'junction' : 'dir')
      const copy = join(dirname(path), 'copy.chipblocks')
      const alias = join(linked, basename(copy))
      const saveCopy = async () => alias
      const duringWrite: typeof writeFileAtomic = async (destination, text, io) => {
        tabs.select('other')
        expect((await tabs.save(save(tabs), 'other', async () => copy)).reason).toMatch(
          /another tab/,
        )
        await writeFileAtomic(destination, text, io)
      }
      const owner = tabs.active?.id
      expect(await tabs.save(save(tabs, true), 'copy', saveCopy, duringWrite)).toMatchObject({
        ok: true,
        path: alias,
      })
      expect(tabs.open(await readProject(copy))).toBe(owner)
      expect(await readFile(copy, 'utf8')).toBe('copy')
    })
  })

  async function projectLink(path: string, skip: (reason: string) => never) {
    const link = join(dirname(path), 'favorite.chipblocks')
    try {
      await symlink(basename(path), link, 'file')
    } catch (error) {
      if (process.platform === 'win32' && errorCode(error) === 'EPERM') {
        skip('Windows did not grant permission to create a file symlink')
      }
      throw error
    }
    return link
  }

  test('Save through a file link preserves it, the displayed name and the target lock', async ({
    skip,
  }) => {
    await withProject(async (tabs, path) => {
      const link = await projectLink(path, skip)
      const ticket = tabs.proposeReplacement(await readProject(link))
      if (!ticket) throw new Error('Expected an Open')
      expect(tabs.acceptReplacement(ticket)).toBe(true)
      tabs.finishOpen(ticket, false)
      expect(tabs.active?.path).toBe(link)
      expect(open(tabs, path)).toBe(tabs.active?.id)
      const lock = await acquireFileLock(
        join(dirname(path), `.${basename(path)}.chipblocks-save.lock`),
        { purpose: 'project' },
      )
      if (!lock.ok) throw new Error(lock.reason)
      try {
        expect((await tabs.save(save(tabs), 'busy', unexpectedDialog)).reason).toMatch(
          /another window/i,
        )
      } finally {
        await lock.lock.release()
      }
      expect(await tabs.save(save(tabs), 'local', unexpectedDialog)).toEqual({
        ok: true,
        path: link,
      })
      expect((await lstat(link)).isSymbolicLink()).toBe(true)
      expect(await readFile(path, 'utf8')).toBe('local')
      await writeFile(path, 'external')
      expect((await tabs.save(save(tabs, true), 'overwrite', async () => path)).reason).toMatch(
        /changed on disk/,
      )
      expect(await readFile(path, 'utf8')).toBe('external')
    })
  })

  test('a dangling or redirected project link never turns into a new file', async ({ skip }) => {
    await withProject(async (tabs, path) => {
      const link = await projectLink(path, skip)
      const second = join(dirname(path), 'second.chipblocks')
      await writeFile(second, 'original')
      const id = tabs.active?.id
      if (!id) throw new Error('Expected the original tab')
      expect(tabs.replace(id, await readProject(link))).toBe(true)
      const redirect: typeof writeFileAtomic = async (destination, text, io) => {
        await rm(link)
        await symlink(second, link)
        await writeFileAtomic(destination, text, io)
      }
      expect((await tabs.save(save(tabs), 'edit', unexpectedDialog, redirect)).ok).toBe(false)
      expect((await tabs.save(save(tabs), 'edit', unexpectedDialog)).ok).toBe(false)
      expect(await readFile(path, 'utf8')).toBe('original')
      expect(await readFile(second, 'utf8')).toBe('original')
      await rm(second)
      expect((await tabs.save(save(tabs, true), 'edit', async () => link)).ok).toBe(false)
      expect((await lstat(link)).isSymbolicLink()).toBe(true)
      await expect(readFile(second)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  test('concurrent windows cannot both report success for different edits to the same original', async () => {
    await withProject(async (left, path) => {
      const right = new CircuitTabs()
      right.select(open(right, path, 'original'))
      const results = await Promise.all([
        left.save(save(left), 'left', unexpectedDialog),
        right.save(save(right), 'right', unexpectedDialog),
      ])
      expect(results.filter((result) => result.ok)).toHaveLength(1)
      const winner = results[0].ok ? 'left' : 'right'
      expect(await readFile(path, 'utf8')).toBe(winner)
      const other = results[0].ok ? right : left
      const retry = await other.save(save(other), 'retry', unexpectedDialog)
      expect(retry.reason).toMatch(/changed on disk/)
      expect(await readFile(path, 'utf8')).toBe(winner)
    })
  })

  test('Save As also respects an active writer and never removes its lock', async () => {
    await withProject(async (tabs, path) => {
      const copy = `${path}.copy`
      const lockPath = join(dirname(copy), `.${basename(copy)}.chipblocks-save.lock`)
      const held = await acquireFileLock(lockPath, { purpose: 'project' })
      if (!held.ok) throw new Error(held.reason)
      try {
        const result = await tabs.save(save(tabs, true), 'copy', async () => copy)
        expect(result.ok).toBe(false)
        expect(result.reason).toMatch(/another window is saving/i)
        expect(tabs.active?.path).toBe(path)
        expect(await readFile(lockPath, 'utf8')).toContain(held.lock.owner.token)
        await expect(readFile(copy)).rejects.toMatchObject({ code: 'ENOENT' })
      } finally {
        await held.lock.release()
      }
      expect((await tabs.save(save(tabs, true), 'copy', async () => copy)).ok).toBe(true)
      expect(await readFile(copy, 'utf8')).toBe('copy')
    })
  })

  test('a failed save leaves a moved project directory missing', async () => {
    await withProject(async (tabs, path) => {
      const folder = join(dirname(path), 'removed')
      const missing = join(folder, 'old.chipblocks')
      tabs.select(open(tabs, missing))
      expect((await tabs.save(save(tabs), 'local', unexpectedDialog)).ok).toBe(false)
      await expect(readdir(folder)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  test('a same-size edit with the original timestamp survives Save and Save As to the same path', async () => {
    await withProject(async (tabs, path) => {
      await writeFile(path, 'external')
      await utimes(path, timestamp, timestamp)
      const id = tabs.active?.id
      expect(tabs.open(file(path, 'external'))).toBe(id)
      for (const as of [false, true]) {
        const result = await tabs.save(save(tabs, as), 'local', async () => path)
        expect(result.ok).toBe(false)
        expect(result.reason).toMatch(/changed on disk.*Save Circuit As/)
        expect(await readFile(path, 'utf8')).toBe('external')
      }
      const copy = `${path}.copy.chipblocks`
      expect((await tabs.save(save(tabs, true), 'local', async () => copy)).ok).toBe(true)
      expect(await readFile(copy, 'utf8')).toBe('local')
      expect((await tabs.save(save(tabs), 'edited again', unexpectedDialog)).ok).toBe(true)
      expect(await readFile(copy, 'utf8')).toBe('edited again')
      expect(await readFile(path, 'utf8')).toBe('external')
    })
  })

  test('identical rewrites, touches and a matching outside save do not produce false conflicts', async () => {
    await withProject(async (tabs, path) => {
      await writeFile(path, 'original')
      await utimes(path, 1, 1)
      expect((await tabs.save(save(tabs), 'first', unexpectedDialog)).ok).toBe(true)
      expect((await tabs.save(save(tabs), 'second', unexpectedDialog)).ok).toBe(true)
      await writeFile(path, 'same as local')
      expect((await tabs.save(save(tabs), 'same as local', unexpectedDialog)).ok).toBe(true)
      expect(await readFile(path, 'utf8')).toBe('same as local')
    })
  })

  test('deleting the file does not silently recreate it', async () => {
    await withProject(async (tabs, path) => {
      await rm(path)
      const result = await tabs.save(save(tabs), 'local', unexpectedDialog)
      expect(result.ok).toBe(false)
      expect(result.reason).toMatch(/moved or deleted.*Save Circuit As/)
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  test('a directory replacing the project file blocks Save and stays intact', async () => {
    await withProject(async (tabs, path) => {
      await rm(path)
      await mkdir(path)
      const result = await tabs.save(save(tabs), 'local', unexpectedDialog)
      expect(result.ok).toBe(false)
      expect(result.reason).toMatch(/no longer points to a file.*Save Circuit As/)
      expect(await readdir(path)).toEqual([])
    })
  })

  test('a native Open takes a fresh snapshot and the save checks again at the rename', async () => {
    await withProject(async (tabs, path) => {
      const id = tabs.active?.id
      if (!id) throw new Error('Expected an open project')
      await writeFile(path, 'reloaded')
      expect(tabs.replace(id, file(path, 'reloaded'))).toBe(true)
      expect((await tabs.save(save(tabs), 'saved', unexpectedDialog)).ok).toBe(true)
      const racingWrite: typeof writeFileAtomic = (to, text, io) =>
        writeFileAtomic(to, text, {
          ...io,
          writeFile: async (tmp, body) => {
            await writeFile(tmp, body)
            await writeFile(path, 'changed during save')
          },
        })
      const result = await tabs.save(save(tabs), 'local', unexpectedDialog, racingWrite)
      expect(result.ok).toBe(false)
      expect(await readFile(path, 'utf8')).toBe('changed during save')
    })
  })
})
