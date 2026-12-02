// Screen capture engine for dsh-screen-sense.
//
// Two capture paths, picked automatically:
//
//  1. Electron (the normal case inside DeepSeek Harness): the renderer-free
//     desktopCapturer API grabs the primary display at physical pixel
//     resolution, so HiDPI screens come back sharp and no helper process is
//     needed. Fast (~50-200 ms) and safe with running antivirus software.
//
//  2. Windows fallback (plain Node host): a small GDI PowerShell script is
//     spawned per capture and reports through a status file. It stays DPI
//     unaware, so a scaled display yields the scaled desktop. Kept minimal on
//     purpose: scripts that mix P/Invoke DPI calls with screen grabs are
//     regularly blocked by AMSI as "malicious content".
//
// macOS and Linux fall back to the system screenshot tools.

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'
const HERE = dirname(fileURLToPath(import.meta.url))
const PS_SCRIPT = join(HERE, 'win-capture.ps1')
const PICK_SCRIPT = join(HERE, 'win-pick.ps1')
const CAPTURE_TIMEOUT_MS = 60000

function parsePngSize(buffer) {
  if (buffer.length < 24) return undefined
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) return undefined
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

function runCommand(command, args, timeoutMs = CAPTURE_TIMEOUT_MS, { hideWindow = true } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, args, { windowsHide: hideWindow, stdio: 'ignore' })
    } catch (error) {
      reject(new Error(`${command} could not be started: ${error.message}`))
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      reject(new Error(`${command} timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    timer.unref?.()
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(new Error(`${command} could not be started: ${error.message}`))
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code })
    })
  })
}

export class ScreenCapture {
  #screen = null
  #electron = undefined
  #workDir = null
  #disposed = false

  get platform() {
    return process.platform
  }

  async #electronApi() {
    if (this.#electron !== undefined) return this.#electron
    if (!process.versions.electron) {
      this.#electron = null
      return null
    }
    try {
      const require = createRequire(import.meta.url)
      const electron = require('electron')
      if (!electron.desktopCapturer || !electron.screen) {
        this.#electron = null
        return null
      }
      // screen.getPrimaryDisplay() throws until the app is ready.
      electron.screen.getPrimaryDisplay()
      this.#electron = electron
    } catch {
      this.#electron = null
    }
    return this.#electron
  }

  async #primaryDisplay() {
    const electron = await this.#electronApi()
    if (!electron) return null
    const display = electron.screen.getPrimaryDisplay()
    const scaleFactor = display.scaleFactor || 1
    return {
      id: display.id,
      scaleFactor,
      // Physical pixel size: what the capture actually produces.
      width: Math.round(display.size.width * scaleFactor),
      height: Math.round(display.size.height * scaleFactor),
      // Logical size: the coordinate space the model and presets use.
      logicalWidth: display.size.width,
      logicalHeight: display.size.height,
    }
  }

  async screen() {
    if (this.#screen) return this.#screen
    const primary = await this.#primaryDisplay()
    if (primary) {
      // Logical pixels keep coordinates stable between the Electron and the
      // PowerShell path, which is DPI unaware and can only see logical pixels.
      this.#screen = {
        x: 0,
        y: 0,
        width: primary.logicalWidth,
        height: primary.logicalHeight,
        scaleFactor: primary.scaleFactor,
      }
      return this.#screen
    }
    if (IS_WIN) {
      const status = await this.#runWindows(['-Mode', 'screen'])
      // "OK screen x y width height"
      const parts = status.split(/\s+/)
      this.#screen = { x: Number(parts[2]), y: Number(parts[3]), width: Number(parts[4]), height: Number(parts[5]) }
      return this.#screen
    }
    // Non-Windows geometry is unknown up front; a full capture reports it.
    this.#screen = { x: 0, y: 0, width: 0, height: 0, unknown: true }
    return this.#screen
  }

  async capture({ x, y, width, height, scale = 1, format = 'png', quality = 82, outPath }) {
    if (this.#disposed) throw new Error('screen capture engine is disposed')
    if (!outPath) throw new Error('screen capture requires an output path')
    await mkdir(dirname(outPath), { recursive: true })
    const clampedScale = Math.min(1, Math.max(0.05, Number.isFinite(scale) ? scale : 1))
    const rect = {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
    }
    if (rect.width <= 0 || rect.height <= 0) throw new Error('capture region width and height must be positive')

    const primary = await this.#primaryDisplay()
    if (primary) {
      return this.#captureElectron({ primary, rect, scale: clampedScale, format, quality, outPath })
    }
    if (IS_WIN) {
      const status = await this.#runWindows([
        '-Mode', 'capture',
        '-X', String(rect.x),
        '-Y', String(rect.y),
        '-W', String(rect.width),
        '-H', String(rect.height),
        '-Out', outPath,
        '-Scale', String(clampedScale),
        '-Format', format === 'jpeg' || format === 'jpg' ? 'jpeg' : 'png',
      ])
      const parts = status.split(/\s+/)
      return { width: Number(parts[2]), height: Number(parts[3]) }
    }
    return this.#captureNative({ rect, outPath })
  }

  dispose() {
    this.#disposed = true
    const dir = this.#workDir
    this.#workDir = null
    if (dir) rm(dir, { recursive: true, force: true }).catch(() => {})
  }

  /**
   * Grab a tiny raw bitmap (BGRA) of the rectangle for cheap change detection.
   * Returns null when the Electron screen API is unavailable, in which case the
   * caller should fall back to comparing captured files.
   */
  async probe({ x, y, width, height, scale = 0.2 }) {
    if (this.#disposed) throw new Error('screen capture engine is disposed')
    const primary = await this.#primaryDisplay()
    if (!primary) return null
    const electron = this.#electron
    const sources = await electron.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: primary.width, height: primary.height },
      fetchWindowIcons: false,
    })
    if (!sources.length) return null
    const source = sources.find((item) => String(item.display_id) === String(primary.id)) ?? sources[0]
    const image = source.thumbnail
    if (!image || image.isEmpty()) return null

    const size = image.getSize()
    const ratioX = size.width / primary.logicalWidth
    const ratioY = size.height / primary.logicalHeight
    const rect = {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.max(1, Math.round(width)),
      height: Math.max(1, Math.round(height)),
    }
    const left = Math.max(0, Math.min(size.width - 1, Math.round(rect.x * ratioX)))
    const top = Math.max(0, Math.min(size.height - 1, Math.round(rect.y * ratioY)))
    const right = Math.max(left + 1, Math.min(size.width, Math.round((rect.x + rect.width) * ratioX)))
    const bottom = Math.max(top + 1, Math.min(size.height, Math.round((rect.y + rect.height) * ratioY)))

    const cropped = image.crop({ x: left, y: top, width: right - left, height: bottom - top })
    const clamped = Math.min(1, Math.max(0.02, Number.isFinite(scale) ? scale : 0.2))
    // A fixed probe grid keeps byte layout stable across calls: desktopCapturer can
    // hand back thumbnails at slightly different sizes, and a size mismatch would
    // otherwise look like "100% of the pixels changed" on an unchanged screen.
    const probeWidth = Math.max(8, Math.min(160, Math.round((cropped.getSize().width * clamped))))
    const probeHeight = Math.max(8, Math.round((probeWidth * cropped.getSize().height) / cropped.getSize().width))
    const small = cropped.resize({ width: probeWidth, height: probeHeight, quality: 'good' })
    const final = small.getSize()
    return { width: final.width, height: final.height, data: small.toBitmap() }
  }

  async #captureElectron({ primary, rect, scale, format, quality, outPath }) {
    const electron = this.#electron
    const sources = await electron.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: primary.width, height: primary.height },
      fetchWindowIcons: false,
    })
    if (!sources.length) throw new Error('the desktop capture API returned no screens')
    const source = sources.find((item) => String(item.display_id) === String(primary.id)) ?? sources[0]
    const image = source.thumbnail
    if (!image || image.isEmpty()) throw new Error('the desktop capture API returned an empty image')

    const size = image.getSize()
    const ratioX = size.width / primary.logicalWidth
    const ratioY = size.height / primary.logicalHeight
    const left = Math.max(0, Math.min(size.width - 1, Math.round(rect.x * ratioX)))
    const top = Math.max(0, Math.min(size.height - 1, Math.round(rect.y * ratioY)))
    const right = Math.max(left + 1, Math.min(size.width, Math.round((rect.x + rect.width) * ratioX)))
    const bottom = Math.max(top + 1, Math.min(size.height, Math.round((rect.y + rect.height) * ratioY)))

    let result = image.crop({ x: left, y: top, width: right - left, height: bottom - top })
    if (scale < 0.999) {
      const cropped = result.getSize()
      result = result.resize({
        width: Math.max(1, Math.round(cropped.width * scale)),
        height: Math.max(1, Math.round(cropped.height * scale)),
        quality: 'best',
      })
    }
    const buffer = format === 'jpeg' || format === 'jpg' ? result.toJPEG(Math.round(quality)) : result.toPNG()
    await writeFile(outPath, buffer)
    const final = result.getSize()
    return { width: final.width, height: final.height }
  }

  async #runScript(scriptPath, extraArgs = [], { timeoutMs = CAPTURE_TIMEOUT_MS, hideWindow = true } = {}) {
    const dir = await this.#ensureWorkDir()
    const statusPath = join(dir, `status-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`)
    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-File', scriptPath,
      ...extraArgs,
      '-Status', statusPath,
    ]
    const { code } = await runCommand('powershell.exe', args, timeoutMs, { hideWindow })
    let text = ''
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        text = (await readFile(statusPath, 'utf8')).trim()
        if (text) break
      } catch {
        // not written yet
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    if (!text) throw new Error(`screen helper reported nothing (exit code ${code})`)
    if (text.startsWith('ERR ')) throw new Error(`screen helper failed: ${text.slice(4)}`)
    return text
  }

  async #runWindows(extraArgs) {
    return this.#runScript(PS_SCRIPT, extraArgs)
  }

  // Lets the user draw the rectangle themselves: a dim overlay covers the
  // primary display, the drag is measured, and only the coordinates come back.
  async pick({ timeoutSec = 120 } = {}) {
    if (this.#disposed) throw new Error('screen capture engine is disposed')
    if (!IS_WIN) {
      throw new Error('drag-to-select is only implemented on Windows; pass region="x,y,width,height" or a preset instead')
    }
    const seconds = Math.min(600, Math.max(10, Math.round(Number(timeoutSec) || 120)))
    let text
    try {
      text = await this.#runScript(PICK_SCRIPT, ['-TimeoutSec', String(seconds)], {
        timeoutMs: (seconds + 20) * 1000,
        // The overlay is the whole point: it must be allowed to appear.
        hideWindow: false,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/cancelled/i.test(message)) throw new Error('picking was cancelled')
      if (/timed out/i.test(message)) throw new Error(`picking timed out after ${seconds}s`)
      throw error
    }
    const parts = text.split(/\s+/)
    if (parts[0] !== 'OK' || parts.length < 5) throw new Error(`unexpected picker reply "${text}"`)
    const [x, y, width, height] = [parts[1], parts[2], parts[3], parts[4]].map((value) => Math.round(Number(value)))
    if (![x, y, width, height].every((value) => Number.isFinite(value)) || width <= 0 || height <= 0) {
      throw new Error(`picker returned an invalid rectangle "${text}"`)
    }
    return { x, y, width, height }
  }

  async #ensureWorkDir() {
    if (this.#workDir) return this.#workDir
    this.#workDir = await mkdtemp(join(tmpdir(), 'dsh-screen-sense-'))
    return this.#workDir
  }

  async #captureNative({ rect, outPath }) {
    const region = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    if (IS_MAC) {
      await runCommand('screencapture', ['-x', `-R${region.x},${region.y},${region.width},${region.height}`, outPath])
    } else {
      const ok = await this.#tryLinuxTools(region, outPath)
      if (!ok) throw new Error('no supported screenshot tool found (install grim, maim, imagemagick or gnome-screenshot)')
    }
    const buffer = await readFile(outPath)
    return parsePngSize(buffer) ?? { width: region.width, height: region.height }
  }

  async #tryLinuxTools(region, outPath) {
    const attempts = [
      ['grim', ['-g', `${region.x},${region.y} ${region.width}x${region.height}`, outPath]],
      ['maim', ['-g', `${region.width}x${region.height}+${region.x}+${region.y}`, outPath]],
      ['import', ['-window', 'root', '-crop', `${region.width}x${region.height}+${region.x}+${region.y}`, outPath]],
    ]
    let lastError
    for (const [command, args] of attempts) {
      try {
        await runCommand(command, args)
        return true
      } catch (error) {
        lastError = error
      }
    }
    if (lastError) throw new Error(lastError.message)
    return false
  }
}

export { parsePngSize }
