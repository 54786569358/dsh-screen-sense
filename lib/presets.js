// Named capture regions ("presets") persisted next to the harness settings.
//
// The store is intentionally tiny and dependency free: one JSON document,
// validated on read, written atomically (temp file + rename) so a crash never
// leaves a half-written presets file behind.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/
const MAX_PRESETS = 64

export function harnessHome() {
  const fromEnv = process.env.DSH_HOME?.trim()
  if (fromEnv) return fromEnv
  const profileDir = process.env.DSH_PROFILE_DIR?.trim()
  if (profileDir) return join(profileDir, '..', '..')
  return join(homedir(), '.dsh')
}

export function stateRoot() {
  return join(harnessHome(), 'screen-sense')
}

export function normalizeName(name) {
  const value = String(name ?? '').trim()
  if (!NAME_PATTERN.test(value)) {
    throw new Error(`invalid preset name "${value}": use 1-40 characters of letters, digits, dot, dash or underscore`)
  }
  return value
}

export function normalizeRect(input) {
  const round = (value) => Math.round(Number(value))
  const x = round(input?.x)
  const y = round(input?.y)
  const width = round(input?.width)
  const height = round(input?.height)
  if (![x, y, width, height].every((value) => Number.isFinite(value))) {
    throw new Error('preset region needs numeric x, y, width and height')
  }
  if (width <= 0 || height <= 0) {
    throw new Error('preset region width and height must be positive')
  }
  if (width > 20000 || height > 20000 || Math.abs(x) > 20000 || Math.abs(y) > 20000) {
    throw new Error('preset region is out of range')
  }
  return { x, y, width, height }
}

export class PresetStore {
  #path
  #root
  #cache = null

  constructor(root = stateRoot()) {
    this.#root = root
    this.#path = join(root, 'presets.json')
  }

  get path() {
    return this.#path
  }

  async #read() {
    if (this.#cache) return this.#cache
    let doc
    try {
      doc = JSON.parse(await readFile(this.#path, 'utf8'))
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        doc = { version: 1, presets: {} }
      } else if (error instanceof SyntaxError) {
        doc = { version: 1, presets: {} }
      } else {
        throw error
      }
    }
    const presets = {}
    const source = doc && typeof doc === 'object' ? doc.presets : undefined
    if (source && typeof source === 'object') {
      for (const [name, value] of Object.entries(source)) {
        if (!NAME_PATTERN.test(name)) continue
        try {
          presets[name] = { ...normalizeRect(value), ...(value.note ? { note: String(value.note).slice(0, 200) } : {}) }
        } catch {
          // drop malformed entries instead of failing the whole store
        }
      }
    }
    this.#cache = { version: 1, presets }
    return this.#cache
  }

  async #write(doc) {
    await mkdir(this.#root, { recursive: true })
    const temp = `${this.#path}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
    await rename(temp, this.#path)
  }

  async list() {
    const doc = await this.#read()
    return Object.entries(doc.presets)
      .map(([name, value]) => ({ name, x: value.x, y: value.y, width: value.width, height: value.height, ...(value.note ? { note: value.note } : {}) }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  async get(name) {
    const key = normalizeName(name)
    const doc = await this.#read()
    let stored = doc.presets[key]
    let resolved = key
    if (!stored) {
      // Preset names are case sensitive on disk but users rarely are: accept
      // "Chat" for a preset saved as "chat" instead of "no such preset".
      const folded = key.toLowerCase()
      const match = Object.keys(doc.presets).find((candidate) => candidate.toLowerCase() === folded)
      if (match) {
        stored = doc.presets[match]
        resolved = match
      }
    }
    if (!stored) return undefined
    return { name: resolved, x: stored.x, y: stored.y, width: stored.width, height: stored.height, ...(stored.note ? { note: stored.note } : {}) }
  }

  async set(name, rect, note) {
    const key = normalizeName(name)
    const next = normalizeRect(rect)
    const doc = await this.#read()
    if (!doc.presets[key] && Object.keys(doc.presets).length >= MAX_PRESETS) {
      throw new Error(`preset limit reached (${MAX_PRESETS}); remove one first`)
    }
    doc.presets[key] = { ...next, ...(note ? { note: String(note).slice(0, 200) } : {}) }
    await this.#write(doc)
    this.#cache = doc
    return this.get(key)
  }

  async remove(name) {
    const key = normalizeName(name)
    const doc = await this.#read()
    const existed = Boolean(doc.presets[key])
    delete doc.presets[key]
    if (existed) {
      await this.#write(doc)
      this.#cache = doc
    }
    return existed
  }
}
