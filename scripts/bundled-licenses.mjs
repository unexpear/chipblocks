import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'

const root = dirname(import.meta.dirname)
const read = (path) => readFileSync(join(root, path), 'utf8')
const { packages } = JSON.parse(read('package-lock.json'))

// The renderer also imports mathjs and yaml, even though npm calls them dev dependencies.
const included = new Set(Object.keys(packages).filter((dir) => dir && !packages[dir].dev))
function include(dir) {
  if (included.has(dir)) return
  included.add(dir)
  for (const name of Object.keys(packages[dir].dependencies ?? {})) {
    let parent = dir
    while (parent !== '.' && !packages[`${parent}/node_modules/${name}`]) {
      parent = posix.dirname(parent)
    }
    include(posix.join(parent, 'node_modules', name))
  }
}
include('node_modules/mathjs')
include('node_modules/yaml')

function notices(dir) {
  const { name, version, license } = JSON.parse(read(`${dir}/package.json`))
  if (version !== packages[dir].version) throw new Error(`Run npm ci to install the locked ${name}`)
  const texts = readdirSync(join(root, dir))
    .filter((file) => /^(licen[cs]e|notice)(\.(md|txt))?$/i.test(file))
    .sort()
    .map((file) => read(`${dir}/${file}`))
  // These two packages publish their notices in source headers only.
  if (name === 'seedrandom') {
    texts.push(read(`${dir}/seedrandom.js`).match(/^\/\*[\s\S]*?\*\//)?.[0])
    texts.push(read(`${dir}/lib/alea.js`).match(/^(?:\/\/[^\n]*\n|\r?\n)+/)?.[0])
  }
  if (name === 'javascript-natural-sort') {
    texts.push(read(`${dir}/naturalSort.js`).match(/^\/\*[\s\S]*?\*\//)?.[0])
    // The header names the MIT license and author. Supply the standard grant as well.
    texts.push(read('LICENSE').match(/Permission is hereby granted[\s\S]+/)?.[0])
  }
  if (!texts.length || texts.some((text) => !text?.trim())) {
    throw new Error(`Missing license text for ${name}@${version}`)
  }
  return [`===== ${name}@${version} (${license}) =====`, ...texts].join('\n\n')
}

const output = [...included].sort().map(notices).join('\n\n')
mkdirSync('build', { recursive: true })
writeFileSync('build/BUNDLED-LICENSES.txt', output)
