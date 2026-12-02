// dsh-screen-sense — screen capture tools for DeepSeek Harness agents.
//
// Two model-facing tools:
//   screen_capture  capture the screen (or a named/rectangular region) and hand
//                   the picture back to the model as an image block
//   screen_regions  list / set / remove named capture regions ("presets")
//
// Every capture is also written to disk so the user can open the original.

import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { basename, join, resolve as resolvePath } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

import { ScreenCapture } from './lib/capture.js'
import { PresetStore, stateRoot } from './lib/presets.js'

export const name = 'screen-sense'
export const inject = ['tools']

const PLUGIN_VERSION = '0.5.3'

const FULL_ALIASES = new Set(['full', 'screen', 'all', 'desktop', 'everything'])

function clamp(value, minimum, maximum) {
  const number = Number(value)
  if (!Number.isFinite(number)) return minimum
  return Math.min(maximum, Math.max(minimum, number))
}

function parseRectExpression(expression) {
  const text = String(expression ?? '').trim()
  if (!text) throw new Error('region is empty')
  const numbers = text
    .replace(/[×xX*]/g, ',')
    .replace(/[;,\s]+/g, ',')
    .split(',')
    .filter((part) => part.length > 0)
    .map((part) => Number(part))
  if (numbers.length !== 4 || numbers.some((value) => !Number.isFinite(value))) {
    throw new Error(`cannot read region "${text}": use "full" or "x,y,width,height" (for example "120,80,900,600")`)
  }
  const [x, y, width, height] = numbers.map((value) => Math.round(value))
  if (width <= 0 || height <= 0) throw new Error('region width and height must be positive')
  if (width > 30000 || height > 30000) throw new Error('region is larger than any screen')
  return { x, y, width, height }
}

function fullRect(screen) {
  if (!screen || screen.unknown || !(screen.width > 0) || !(screen.height > 0)) {
    throw new Error('screen bounds are not known yet: capture "full" once on Windows, or pass an explicit x,y,width,height')
  }
  return { x: screen.x, y: screen.y, width: screen.width, height: screen.height }
}

function describeRect(rect) {
  return `${rect.x},${rect.y} ${rect.width}x${rect.height}`
}

// Only the primary display is captured, so a rectangle that reaches outside it
// would come back as black padding. Clamp to the screen and say so.
function clampToScreen(rect, screen) {
  if (!screen || screen.unknown || !(screen.width > 0) || !(screen.height > 0)) return { rect, clipped: false }
  const left = Math.max(screen.x, rect.x)
  const top = Math.max(screen.y, rect.y)
  const right = Math.min(screen.x + screen.width, rect.x + rect.width)
  const bottom = Math.min(screen.y + screen.height, rect.y + rect.height)
  if (right <= left || bottom <= top) {
    throw new Error(
      `region ${describeRect(rect)} does not overlap the screen ${screen.x},${screen.y} ${screen.width}x${screen.height}; only the primary display is captured`,
    )
  }
  const inside = left === rect.x && top === rect.y && right === rect.x + rect.width && bottom === rect.y + rect.height
  if (inside) return { rect, clipped: false }
  return { rect: { x: left, y: top, width: right - left, height: bottom - top }, clipped: true }
}

function rectInside(rect, screen) {
  return (
    rect.x >= screen.x &&
    rect.y >= screen.y &&
    rect.x + rect.width <= screen.x + screen.width &&
    rect.y + rect.height <= screen.y + screen.height
  )
}

async function canEmitImages(ctx, exec) {
  try {
    const llm = ctx.get('llm')
    if (!llm || typeof llm.resolveModelInfo !== 'function') return true
    const agent = exec?.agent
    const header = agent?.session?.requestHeader ? await agent.session.requestHeader() : undefined
    const config = header?.config ?? agent?.options ?? {}
    if (typeof config.provider !== 'string' || typeof config.model !== 'string') return true
    const info = await llm.resolveModelInfo(config.provider, config.model, exec.signal)
    const modalities = info?.inputModalities
    if (!Array.isArray(modalities) || modalities.length === 0) return true
    return modalities.includes('image')
  } catch {
    // Unknown route metadata is not a reason to withhold the picture.
    return true
  }
}

function shotStamp(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`
}

function normalizeSettings(config) {
  const source = config && typeof config === 'object' ? config : {}
  return {
    keepShots: Math.round(clamp(source.keepShots ?? 40, 1, 500)),
    defaultScale: clamp(source.defaultScale ?? 1, 0.1, 1),
    emitImages: source.emitImages !== false,
  }
}

export function apply(ctx, config = {}) {
  const settings = normalizeSettings(config)
  const engine = new ScreenCapture()
  const store = new PresetStore()
  const shotsDir = join(stateRoot(), 'shots')

  // Diagnostics: record which build the host actually mounted, so a stale
  // running process is visible instead of guessed at.
  void (async () => {
    try {
      const root = stateRoot()
      await mkdir(root, { recursive: true })
      await appendFile(
        join(root, 'boot.jsonl'),
        `${JSON.stringify({ at: new Date().toISOString(), version: PLUGIN_VERSION, phase: 'apply', pid: process.pid })}\n`,
      )
    } catch {
      // diagnostics only
    }
  })()

  const resolveRegion = async (expression) => {
    const text = String(expression ?? '').trim()
    if (!text || FULL_ALIASES.has(text.toLowerCase())) {
      return { rect: fullRect(await engine.screen()), label: 'full' }
    }
    const preset = await store.get(text).catch(() => undefined)
    if (preset) {
      return { rect: { x: preset.x, y: preset.y, width: preset.width, height: preset.height }, label: preset.name, preset: preset.name }
    }
    if (/[\d,;\s×]/.test(text)) return { rect: parseRectExpression(text), label: text }
    const saved = (await store.list()).map((item) => item.name)
    throw new Error(
      saved.length > 0
        ? `unknown region "${text}": saved regions are ${saved.join(', ')}; pass "full" or "x,y,width,height"`
        : `unknown region "${text}": no saved regions yet; pass "full" or "x,y,width,height", or save one with screen_regions`,
    )
  }

  const pruneShots = async () => {
    try {
      const names = (await readdir(shotsDir)).filter((file) => file.startsWith('shot-')).sort()
      const excess = names.length - settings.keepShots
      for (let index = 0; index < excess; index += 1) {
        await rm(join(shotsDir, names[index]), { force: true })
      }
    } catch {
      // housekeeping only
    }
  }

  const performCapture = async (exec, resolved, options = {}) => {
    const screen = await engine.screen()
    const clamped = clampToScreen(resolved.rect, screen)
    const scale = clamp(options.scale ?? settings.defaultScale, 0.1, 1)
    const format = options.format === 'jpeg' || options.format === 'jpg' ? 'jpeg' : 'png'
    const quality = Math.round(clamp(options.quality ?? 82, 20, 100))
    const delayMs = Math.round(clamp(options.delayMs ?? 0, 0, 15000))
    if (delayMs > 0) await new Promise((done) => setTimeout(done, delayMs))

    await mkdir(shotsDir, { recursive: true })
    const outPath =
      typeof options.savePath === 'string' && options.savePath.trim()
        ? resolvePath(options.savePath.trim())
        : join(shotsDir, `shot-${shotStamp()}.${format === 'jpeg' ? 'jpg' : 'png'}`)

    const started = Date.now()
    const { width, height } = await engine.capture({
      x: clamped.rect.x,
      y: clamped.rect.y,
      width: clamped.rect.width,
      height: clamped.rect.height,
      scale,
      format,
      quality,
      outPath,
    })
    const durationMs = Date.now() - started

    const value = {
      path: outPath,
      width,
      height,
      region: clamped.rect,
      scale,
      format,
      durationMs,
      ...(clamped.clipped ? { clipped: true, requested: resolved.rect } : {}),
      ...(resolved.preset ? { label: resolved.preset } : {}),
    }
    if (screen && !screen.unknown && screen.width > 0) {
      value.screen = { x: screen.x, y: screen.y, width: screen.width, height: screen.height }
    }

    if (settings.emitImages && (await canEmitImages(ctx, exec))) {
      const attachments = ctx.get('attachments')
      if (attachments && typeof attachments.saveImage === 'function') {
        try {
          const data = await readFile(outPath)
          const ref = await attachments.saveImage({
            data: new Uint8Array(data),
            mediaType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
            name: basename(outPath),
          })
          value.image = {
            attachmentId: ref.attachmentId,
            mediaType: ref.mediaType,
            bytes: ref.bytes,
            width: ref.width,
            height: ref.height,
            ...(ref.name ? { name: ref.name } : {}),
          }
        } catch {
          // The file on disk is authoritative; a failed attachment only costs the inline picture.
        }
      }
    }

    void pruneShots()
    return value
  }

  // ---------------------------------------------------------------------------
  // /look — the composer-side entry point.
  //
  // The slash-command menu is the button: the user types "/" and picks “look”,
  // drags a rectangle on the overlay, and the shot is admitted as a real user
  // message (text + image block) through the session controller, so the model
  // sees it without anybody asking the agent to “take a screenshot first”.
  const captureIntoShots = async (rect, options = {}) => {
    const screen = await engine.screen().catch(() => undefined)
    const clamped = clampToScreen(rect, screen)
    const scale = clamp(options.scale ?? settings.defaultScale, 0.1, 1)
    const quality = Math.round(clamp(options.quality ?? 85, 20, 100))
    const format = 'jpeg'
    await mkdir(shotsDir, { recursive: true })
    const outPath = join(shotsDir, `shot-${shotStamp()}.jpg`)
    const started = Date.now()
    const size = await engine.capture({
      x: clamped.rect.x,
      y: clamped.rect.y,
      width: clamped.rect.width,
      height: clamped.rect.height,
      scale,
      format,
      quality,
      outPath,
    })
    const data = await readFile(outPath)
    void pruneShots()
    return {
      path: outPath,
      width: size.width,
      height: size.height,
      rect: clamped.rect,
      clipped: clamped.clipped,
      durationMs: Date.now() - started,
      base64: data.toString('base64'),
    }
  }

  const runLook = async (invocation, config = {}) => {
    const sessionId = invocation?.agent?.id
    if (!sessionId) throw new Error('取景需要在一个会话里使用：请在对话框输入 /look')
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.prompt !== 'function') {
      throw new Error('这个 Harness 版本没有 sessionController 服务，无法把截图直接发到对话框；请改用 screen_pick 工具')
    }

    const rect = await engine.pick({ timeoutSec: 120 })
    const shot = await captureIntoShots(rect)
    const requestedName = typeof config.name === 'string' && config.name.trim() ? config.name.trim() : ''
    if (requestedName) {
      try {
        await store.set(requestedName, shot.rect)
      } catch {
        // saving the preset is a convenience, not part of the capture contract
      }
    }

    const label = requestedName ? `预设 ${requestedName}：` : ''
    const caption =
      `【屏幕截图】${label}${describeRect(shot.rect)} → ${shot.width}x${shot.height}` +
      `${shot.clipped ? '（已裁剪到屏幕内）' : ''}\n` +
      `文件：${shot.path}`

    await controller.prompt(
      {
        requestId: crypto.randomUUID(),
        sessionId,
        mode: 'queue',
        content: [
          { type: 'image', mediaType: 'image/jpeg', data: shot.base64, name: basename(shot.path) },
          { type: 'text', text: caption },
        ],
      },
      invocation?.signal ?? new AbortController().signal,
    )

    return `已把 ${shot.width}x${shot.height} 的截图发到对话（${shot.durationMs}ms）`
  }

  // ---------------------------------------------------------------------------
  // Continuous watching: re-capture a fixed rectangle on an interval and push a
  // message into the session only when the pixels changed (or every tick, if the
  // caller asked for that). The watcher lives in the host process, so it keeps
  // running while the user is just looking at the screen.
  // Reloading the bundle swaps the module instance, so a plain Map would leave
  // the previous instance's timers running with no way to stop them. The registry
  // is anchored on a process-wide symbol: a fresh instance adopts nothing and
  // silences whatever the outgoing one left behind.
  const WATCHER_REGISTRY = Symbol.for('dsh.screen-sense.watchers@1')
  const staleWatchers = globalThis[WATCHER_REGISTRY]
  if (staleWatchers instanceof Map) {
    for (const stale of staleWatchers.values()) {
      try {
        stale.stopped = true
        if (stale.timer) clearInterval(stale.timer)
        stale.timer = undefined
      } catch {
        // best effort
      }
    }
    staleWatchers.clear()
  }
  const watchers = new Map()
  globalThis[WATCHER_REGISTRY] = watchers

  const watcherKey = (sessionId, label) => `${sessionId}::${String(label).toLowerCase()}`

  // A probe is a tiny frame used only for comparison: the Electron path hands
  // back raw pixels, so a blinking cursor or a clock tick can be told apart from
  // a real change by counting how many pixels actually differ. The first failure
  // pins every later probe to the hash path: mixing the two kinds between ticks
  // would make an unchanged screen compare as "everything changed".
  let probeViaBitmap = typeof engine.probe === 'function'
  const probeFrame = async (rect) => {
    if (probeViaBitmap) {
      try {
        const probe = await engine.probe({ x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 0.2 })
        if (probe && probe.width > 0 && probe.height > 0) return { kind: 'bitmap', width: probe.width, height: probe.height, data: probe.data }
        probeViaBitmap = false
      } catch {
        probeViaBitmap = false
      }
    }
    await mkdir(shotsDir, { recursive: true })
    const probePath = join(shotsDir, `probe-${randomUUID()}.png`)
    try {
      await engine.capture({
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        scale: 0.25,
        format: 'png',
        quality: 80,
        outPath: probePath,
      })
      const data = await readFile(probePath)
      return { kind: 'hash', hash: createHash('sha1').update(data).digest('hex') }
    } finally {
      await rm(probePath, { force: true })
    }
  }

  const changeRatio = (previous, next) => {
    if (!previous || !next || previous.kind !== next.kind) return 1
    if (previous.kind === 'hash') return previous.hash === next.hash ? 0 : 1
    if (previous.width !== next.width || previous.height !== next.height) return 1
    const before = previous.data
    const after = next.data
    const length = Math.min(before.length, after.length)
    const pixels = Math.floor(length / 4)
    if (pixels <= 0) return 1
    let changed = 0
    for (let index = 0; index + 3 < length; index += 4) {
      if (
        Math.abs(before[index] - after[index]) > 12 ||
        Math.abs(before[index + 1] - after[index + 1]) > 12 ||
        Math.abs(before[index + 2] - after[index + 2]) > 12
      ) {
        changed += 1
      }
    }
    return changed / pixels
  }

  const watcherSummary = (watcher) =>
    `${watcher.label}：${describeRect(watcher.rect)}，每 ${watcher.intervalSec}s 抓一次（${watcher.always ? '每帧都发' : '画面变化才发'}），已发 ${watcher.pushes}/${watcher.maxPushes}`

  const stopWatcher = (watcher) => {
    if (!watcher) return false
    watcher.stopped = true
    if (watcher.timer) clearInterval(watcher.timer)
    watcher.timer = undefined
    return watchers.delete(watcher.key)
  }

  const pushFrame = async (watcher, shot, note) => {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.prompt !== 'function') {
      throw new Error('这个 Harness 版本没有 sessionController 服务，无法把截图推送到对话框')
    }
    const caption =
      `【持续观察·${watcher.label}】第 ${watcher.pushes} 帧 · ${describeRect(shot.rect)} → ${shot.width}x${shot.height}` +
      `${note ? ` · ${note}` : ''}\n文件：${shot.path}`
    try {
      await controller.prompt(
        {
          requestId: randomUUID(),
          sessionId: watcher.sessionId,
          mode: 'queue',
          content: [
            { type: 'image', mediaType: 'image/jpeg', data: shot.base64, name: basename(shot.path) },
            { type: 'text', text: caption },
          ],
        },
        new AbortController().signal,
      )
    } catch (error) {
      logBoot({
        phase: 'push-failed',
        command: 'watch',
        error: String(error?.message ?? error),
        stack: String(error?.stack ?? '').slice(0, 1200),
      })
      throw error
    }
  }

  const tickWatcher = async (watcher) => {
    if (!watcher || watcher.stopped || watcher.busy) return
    watcher.busy = true
    try {
      const probe = await probeFrame(watcher.rect)
      const ratio = changeRatio(watcher.baseline, probe)
      const changed = ratio >= watcher.minChangeRatio
      if (!changed && !watcher.always) return
      const shot = await captureIntoShots(watcher.rect, { scale: 0.6, quality: 78 })
      watcher.pushes += 1
      const note = changed ? `画面有变化（约 ${(ratio * 100).toFixed(1)}% 像素）` : '定时帧'
      await pushFrame(watcher, shot, note)
      watcher.baseline = probe
      if (watcher.pushes >= watcher.maxPushes) stopWatcher(watcher)
    } catch {
      watcher.errors += 1
      if (watcher.errors >= 3) stopWatcher(watcher)
    } finally {
      watcher.busy = false
    }
  }

  const startWatcher = async (sessionId, expression, options = {}) => {
    if (!sessionId) throw new Error('持续观察需要在一个会话里启动：请在对话框输入 /watch')
    const resolved = await resolveRegion(expression)
    const screen = await engine.screen().catch(() => undefined)
    const clamped = clampToScreen(resolved.rect, screen)
    if (!(clamped.rect.width >= 5 && clamped.rect.height >= 5)) throw new Error('观察区域太小，至少 5x5 像素')

    const label = String(options.label ?? resolved.label ?? 'full')
    const key = watcherKey(sessionId, label)
    const previous = watchers.get(key)
    if (previous) stopWatcher(previous)

    const watcher = {
      key,
      sessionId,
      label,
      rect: clamped.rect,
      intervalSec: Math.round(clamp(options.intervalSec ?? 10, 1, 300)),
      always: options.always === true,
      maxPushes: Math.round(clamp(options.maxPushes ?? 8, 1, 500)),
      minChangeRatio: clamp(options.minChangeRatio ?? 0.005, 0, 1),
      pushes: 0,
      errors: 0,
      busy: false,
      stopped: false,
      baseline: undefined,
      startedAt: Date.now(),
      timer: undefined,
    }
    watchers.set(key, watcher)

    const first = await captureIntoShots(watcher.rect, { scale: 0.6, quality: 78 })
    watcher.pushes = 1
    await pushFrame(watcher, first, '开始观察')
    watcher.baseline = await probeFrame(watcher.rect)
    watcher.timer = setInterval(() => {
      void tickWatcher(watcher)
    }, watcher.intervalSec * 1000)
    if (typeof watcher.timer.unref === 'function') watcher.timer.unref()
    return watcher
  }

  const listWatchers = (sessionId) => [...watchers.values()].filter((watcher) => watcher.sessionId === sessionId)

  const stopWatchersFor = (sessionId, label) => {
    const matching = [...watchers.values()].filter(
      (watcher) => watcher.sessionId === sessionId && (!label || watcher.label.toLowerCase() === String(label).toLowerCase()),
    )
    for (const watcher of matching) stopWatcher(watcher)
    return matching
  }

  // /watch parsing: "" or "list" → list; "stop [label]" → stop; otherwise
  // "<region> [seconds] [every]" → start.
  const runWatch = async (invocation, rawInput) => {
    const sessionId = invocation?.agent?.id
    if (!sessionId) throw new Error('持续观察需要在一个会话里使用：请在对话框输入 /watch')
    const tokens = String(rawInput ?? '').trim().split(/\s+/).filter((token) => token.length > 0)
    const head = (tokens[0] ?? '').toLowerCase()

    if (tokens.length === 0 || head === 'list') {
      const active = listWatchers(sessionId)
      if (active.length === 0) return '当前没有持续观察任务。用法：/watch <预设名或 x,y,w,h> [秒数] [every]'
      return ['当前持续观察任务：', ...active.map((watcher) => `- ${watcherSummary(watcher)}`)].join('\n')
    }

    if (head === 'stop') {
      const stopped = stopWatchersFor(sessionId, tokens[1])
      if (stopped.length === 0) return '没有匹配的观察任务。'
      return stopped.map((watcher) => `已停止：${watcher.label}`).join('\n')
    }

    const always = tokens.includes('every') || tokens.includes('all')
    const numeric = tokens.slice(1).filter((token) => /^\d+(\.\d+)?$/.test(token))
    const intervalSec = numeric.length > 0 ? Number(numeric[0]) : 10
    const watcher = await startWatcher(sessionId, tokens[0], { intervalSec, always, maxPushes: 8 })
    return `已开始持续观察：${watcherSummary(watcher)}；停止用 /watch stop ${watcher.label}（每推一帧会作为一条消息进入对话）`
  }

  const captureTool = {
    name: 'screen_capture',
    description:
      'Take a screenshot of this computer and return it as an image you can see. Use it when the user asks what is on their screen, points at a window or app, wants UI text read, or wants the same fixed area checked again later. ' +
      'Coordinates are logical pixels from the top-left of the primary display (the numbers Windows reports), so they stay stable on scaled displays. ' +
      'Pass region="full" for the whole desktop, region="x,y,width,height" for a rectangle, or region="<name>" for a region saved with screen_regions. ' +
      'Screenshots are always written to disk; the returned path can be shared or opened by the user.',
    parameters: {
      type: 'object',
      properties: {
        region: {
          type: 'string',
          description: 'What to capture: "full" (default), "x,y,width,height", or a preset name saved by screen_regions.',
        },
        scale: {
          type: 'number',
          description: 'Downscale factor between 0.1 and 1 applied before saving (1 = native pixels). Smaller is cheaper and usually enough to read text.',
        },
        format: {
          type: 'string',
          enum: ['png', 'jpeg'],
          description: 'Image format. png is lossless and best for text; jpeg is smaller for photos and dense UI.',
        },
        quality: {
          type: 'integer',
          description: 'JPEG quality 20-100 (ignored for png). Default 82.',
        },
        delayMs: {
          type: 'integer',
          description: 'Wait this long before capturing, for example to let a menu finish opening.',
        },
        savePath: {
          type: 'string',
          description: 'Absolute file path for the screenshot. Defaults to a timestamped file in the screen-sense shots folder.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          region: {
            type: 'object',
            properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } },
            required: ['x', 'y', 'width', 'height'],
          },
          screen: {
            type: 'object',
            properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } },
            required: ['x', 'y', 'width', 'height'],
          },
          label: { type: 'string' },
          clipped: { type: 'boolean' },
          requested: {
            type: 'object',
            properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } },
            required: ['x', 'y', 'width', 'height'],
          },
          scale: { type: 'number' },
          format: { type: 'string' },
          durationMs: { type: 'integer' },
          image: {
            type: 'object',
            properties: {
              attachmentId: { type: 'string' },
              mediaType: { type: 'string' },
              bytes: { type: 'integer' },
              width: { type: 'integer' },
              height: { type: 'integer' },
              name: { type: 'string' },
            },
            required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
          },
        },
        required: ['path', 'width', 'height'],
        additionalProperties: false,
      },
      presentationMeta(args, value) {
        return { path: value.path }
      },
      render(args, value) {
        const parts = [`Screenshot ${value.width}x${value.height} px`]
        if (value.label) parts.push(`preset ${value.label}`)
        if (value.region) parts.push(`region ${describeRect(value.region)}`)
        if (value.clipped && value.requested) parts.push(`clipped from ${describeRect(value.requested)}`)
        if (value.screen && value.screen.width > 0) parts.push(`screen ${value.screen.width}x${value.screen.height}`)
        if (value.scale && value.scale !== 1) parts.push(`scale ${value.scale}`)
        parts.push(String(value.format ?? 'png'))
        if (typeof value.durationMs === 'number') parts.push(`${value.durationMs} ms`)
        parts.push(value.path)
        const blocks = [{ type: 'text', text: parts.join(' | ') }]
        const image = value.image
        if (image && typeof image.attachmentId === 'string') {
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: image.attachmentId,
              mediaType: image.mediaType,
              bytes: image.bytes,
              width: image.width,
              height: image.height,
              ...(image.name ? { name: image.name } : {}),
            },
          })
        }
        return blocks
      },
    },
    timeoutMs: 90000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const options = args && typeof args === 'object' ? args : {}
      const resolved = await resolveRegion(options.region)
      return performCapture(exec, resolved, options)
    },
  }

  const pickTool = {
    name: 'screen_pick',
    description:
      'Let the user point at a part of their screen instead of typing coordinates: a dim overlay appears, the user drags a rectangle with the mouse, and that rectangle is captured (and can be saved as a preset in the same call). Use this whenever the user says "this area", "here", "what I just circled", or when asking them for pixel numbers would be awkward. Windows only; on other platforms ask for an explicit region instead.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Optional preset name to save the picked rectangle under, so later calls can use region="<name>".',
        },
        note: { type: 'string', description: 'Optional note stored with the preset.' },
        capture: {
          type: 'boolean',
          description: 'Capture the picked rectangle immediately. Default true; set false to only measure it or save a preset.',
        },
        scale: {
          type: 'number',
          description: 'Downscale factor between 0.1 and 1 applied before saving (1 = native pixels).',
        },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format. png for text, jpeg for smaller files.' },
        quality: { type: 'integer', description: 'JPEG quality 20-100 (ignored for png). Default 82.' },
        savePath: { type: 'string', description: 'Absolute file path for the screenshot. Defaults to a timestamped file in the screen-sense shots folder.' },
        timeoutSec: {
          type: 'integer',
          description: 'How long to wait for the user to finish dragging, 10-600 seconds (default 120).',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          region: {
            type: 'object',
            properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } },
            required: ['x', 'y', 'width', 'height'],
          },
          screen: {
            type: 'object',
            properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } },
            required: ['x', 'y', 'width', 'height'],
          },
          preset: { type: 'string' },
          note: { type: 'string' },
          path: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          label: { type: 'string' },
          clipped: { type: 'boolean' },
          requested: {
            type: 'object',
            properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } },
            required: ['x', 'y', 'width', 'height'],
          },
          scale: { type: 'number' },
          format: { type: 'string' },
          durationMs: { type: 'integer' },
          image: {
            type: 'object',
            properties: {
              attachmentId: { type: 'string' },
              mediaType: { type: 'string' },
              bytes: { type: 'integer' },
              width: { type: 'integer' },
              height: { type: 'integer' },
              name: { type: 'string' },
            },
            required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
          },
        },
        required: ['region'],
        additionalProperties: false,
      },
      presentationMeta(args, value) {
        return { path: value.path }
      },
      render(args, value) {
        const lines = [`Picked ${describeRect(value.region)}`]
        if (value.preset) lines.push(`Saved preset ${value.preset}${value.note ? ` (${value.note})` : ''}`)
        if (value.path) {
          const parts = [`Screenshot ${value.width}x${value.height} px`]
          if (value.clipped && value.requested) parts.push(`clipped from ${describeRect(value.requested)}`)
          if (value.scale && value.scale !== 1) parts.push(`scale ${value.scale}`)
          parts.push(String(value.format ?? 'png'))
          if (typeof value.durationMs === 'number') parts.push(`${value.durationMs} ms`)
          parts.push(value.path)
          lines.push(parts.join(' | '))
        } else {
          lines.push('Not captured (capture=false).')
        }
        const blocks = [{ type: 'text', text: lines.join('\n') }]
        const image = value.image
        if (image && typeof image.attachmentId === 'string') {
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: image.attachmentId,
              mediaType: image.mediaType,
              bytes: image.bytes,
              width: image.width,
              height: image.height,
              ...(image.name ? { name: image.name } : {}),
            },
          })
        }
        return blocks
      },
    },
    timeoutMs: 620000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const options = args && typeof args === 'object' ? args : {}
      const rectangle = await engine.pick({ timeoutSec: options.timeoutSec })
      const value = { region: { ...rectangle } }
      if (typeof options.name === 'string' && options.name.trim()) {
        const saved = await store.set(options.name.trim(), rectangle, typeof options.note === 'string' ? options.note : undefined)
        value.preset = saved.name
        if (saved.note) value.note = saved.note
      }
      const screen = await engine.screen().catch(() => undefined)
      if (screen && !screen.unknown && screen.width > 0) {
        value.screen = { x: screen.x, y: screen.y, width: screen.width, height: screen.height }
      }
      if (options.capture !== false) {
        Object.assign(value, await performCapture(exec, { rect: rectangle, preset: value.preset }, options))
      }
      return value
    },
  }

  const regionsTool = {
    name: 'screen_regions',
    description:
      'Manage named capture regions for screen_capture. action="list" shows saved regions and the current screen bounds; action="set" saves a rectangle under a name (region="x,y,width,height" or another preset name, plus optional note); action="remove" deletes one. ' +
      'Presets let the agent watch the same part of the screen across turns without recomputing coordinates.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set', 'remove'], description: 'What to do.' },
        name: { type: 'string', description: 'Preset name: 1-40 characters of letters, digits, dot, dash or underscore. Required for set and remove.' },
        region: { type: 'string', description: 'For set: the rectangle as "x,y,width,height" (logical pixels) or the name of another preset to copy.' },
        note: { type: 'string', description: 'Optional human note stored with the preset.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          action: { type: 'string' },
          presets: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                x: { type: 'integer' },
                y: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
                note: { type: 'string' },
              },
              required: ['name', 'x', 'y', 'width', 'height'],
            },
          },
          region: {
            type: 'object',
            properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } },
            required: ['x', 'y', 'width', 'height'],
          },
          screen: {
            type: 'object',
            properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } },
            required: ['x', 'y', 'width', 'height'],
          },
          removed: { type: 'boolean' },
          warning: { type: 'string' },
        },
        required: ['status', 'action', 'presets'],
        additionalProperties: false,
      },
      render(args, value) {
        const lines = []
        const screen = value.screen
        if (screen && screen.width > 0) {
          lines.push(`Screen ${screen.width}x${screen.height} at ${screen.x},${screen.y}`)
        } else {
          lines.push('Screen bounds unknown on this platform')
        }
        if (value.region) lines.push(`${value.action === 'set' ? 'Saved' : 'Region'} ${describeRect(value.region)}`)
        if (value.action === 'remove') lines.push(value.removed ? 'Preset removed' : 'Preset did not exist')
        if (value.warning) lines.push(`Warning: ${value.warning}`)
        if (value.presets.length === 0) {
          lines.push('No saved regions yet.')
        } else {
          lines.push(`Saved regions (${value.presets.length}):`)
          for (const preset of value.presets) {
            lines.push(`- ${preset.name}: ${describeRect(preset)}${preset.note ? ` (${preset.note})` : ''}`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 20000,
    isConcurrencySafe: () => false,
    async execute(args) {
      const options = args && typeof args === 'object' ? args : {}
      const action = String(options.action ?? '').trim().toLowerCase()
      const name = typeof options.name === 'string' ? options.name.trim() : ''
      const screen = await engine.screen().catch(() => undefined)
      const value = { status: 'ok', action, presets: [] }

      if (action === 'set') {
        if (!name) throw new Error('name is required for action="set"')
        if (typeof options.region !== 'string' || !options.region.trim()) {
          throw new Error('region is required for action="set"')
        }
        const source = options.region.trim()
        const existing = await store.get(source).catch(() => undefined)
        const rect = existing
          ? { x: existing.x, y: existing.y, width: existing.width, height: existing.height }
          : parseRectExpression(source)
        const saved = await store.set(name, rect, typeof options.note === 'string' ? options.note : undefined)
        value.region = { x: saved.x, y: saved.y, width: saved.width, height: saved.height }
        if (screen && !screen.unknown && screen.width > 0 && !rectInside(saved, screen)) {
          value.warning = `region extends outside the screen ${screen.width}x${screen.height}; captures of it are clipped`
        }
      } else if (action === 'remove') {
        if (!name) throw new Error('name is required for action="remove"')
        value.removed = await store.remove(name)
        if (!value.region) delete value.region
      } else if (action !== 'list') {
        throw new Error(`unknown action "${action}": use list, set or remove`)
      }

      value.presets = await store.list()
      if (screen && !screen.unknown && screen.width > 0) {
        value.screen = { x: screen.x, y: screen.y, width: screen.width, height: screen.height }
      }
      if (action === 'remove') delete value.region
      return value
    },
  }

  const watchTool = {
    name: 'screen_watch',
    description:
      'Keep watching a fixed screen area over time instead of taking one snapshot. Start a watcher and every change in that area is captured again and pushed into this conversation as a fresh screenshot message, so you keep seeing an app, a chart, a build log or a game without asking the user to re-send anything. ' +
      'action="start" needs a target (a preset name, "full", or "x,y,width,height"); the first frame is sent immediately. By default only frames whose pixels changed are pushed; pass everyFrame=true to receive one per interval. ' +
      'action="stop" ends the watcher, action="list" reports the active ones. Watchers live in the host process and stop by themselves after maxFrames pushes, so remember to stop them when the user says they are done.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'stop', 'list'],
          description: 'start a watcher, stop one, or list the active watchers of this session.',
        },
        target: {
          type: 'string',
          description: 'What to watch: "full", "x,y,width,height", or a preset name saved with screen_regions. Also the label used by action="stop" (omit it to stop all watchers of this session).',
        },
        intervalSec: {
          type: 'number',
          description: 'Seconds between checks (1-300, default 10). Each check only costs a small downscaled probe unless the pixels changed.',
        },
        everyFrame: {
          type: 'boolean',
          description: 'Push every interval even when nothing changed (default false: only changed frames are pushed).',
        },
        maxFrames: {
          type: 'number',
          description: 'Stop automatically after this many pushed frames (1-500, default 8). Every pushed frame costs one conversation turn, so keep this small unless the user asked for a long stream.',
        },
        minChangeRatio: {
          type: 'number',
          description: 'Ignore changes smaller than this fraction of pixels (0-1, default 0.005 = 0.5%), so a blinking cursor, a clock or a caret does not wake the model on every tick.',
        },
        label: { type: 'string', description: 'Optional label for the watcher and for later stop calls.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          action: { type: 'string' },
          label: { type: 'string' },
          region: {
            type: 'object',
            properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } },
            required: ['x', 'y', 'width', 'height'],
          },
          intervalSec: { type: 'number' },
          everyFrame: { type: 'boolean' },
          maxFrames: { type: 'number' },
          stopped: { type: 'array', items: { type: 'string' } },
          watchers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                region: {
                  type: 'object',
                  properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } },
                  required: ['x', 'y', 'width', 'height'],
                },
                intervalSec: { type: 'number' },
                everyFrame: { type: 'boolean' },
                pushed: { type: 'integer' },
                maxFrames: { type: 'integer' },
              },
              required: ['label', 'region', 'intervalSec', 'everyFrame', 'pushed', 'maxFrames'],
            },
          },
        },
        required: ['status', 'action'],
        additionalProperties: false,
      },
      render(args, value) {
        const text = (() => {
          if (value.action === 'start') {
            return `Watching ${describeRect(value.region)} every ${value.intervalSec}s (max ${value.maxFrames} frames, ${value.everyFrame ? 'every frame' : 'changes only'}). First frame is in the conversation.`
          }
          if (value.action === 'stop') {
            return value.stopped.length === 0 ? 'No watcher matched.' : `Stopped: ${value.stopped.join(', ')}`
          }
          if (value.watchers.length === 0) return 'No active watchers.'
          return value.watchers
            .map((watcher) => `${watcher.label}: ${describeRect(watcher.region)} every ${watcher.intervalSec}s, pushed ${watcher.pushed}/${watcher.maxFrames}`)
            .join('\n')
        })()
        return [{ type: 'text', text }]
      },
    },
    timeoutMs: 120000,
    execute: async (args, exec) => {
      const sessionId = exec?.agent?.id
      const action = String(args?.action ?? 'list').toLowerCase()
      const value = { status: 'ok', action }

      if (action === 'list') {
        value.watchers = listWatchers(sessionId).map((watcher) => ({
          label: watcher.label,
          region: watcher.rect,
          intervalSec: watcher.intervalSec,
          everyFrame: watcher.always,
          pushed: watcher.pushes,
          maxFrames: watcher.maxPushes,
        }))
        return value
      }

      if (action === 'stop') {
        const label = typeof args?.target === 'string' && args.target.trim() ? args.target.trim() : undefined
        value.stopped = stopWatchersFor(sessionId, label).map((watcher) => watcher.label)
        return value
      }

      if (action !== 'start') throw new Error(`unknown action "${action}": use start, stop or list`)
      if (typeof args?.target !== 'string' || !args.target.trim()) throw new Error('target is required for action="start"')

      const watcher = await startWatcher(sessionId, args.target.trim(), {
        intervalSec: args?.intervalSec,
        always: args?.everyFrame === true,
        maxPushes: args?.maxFrames,
        minChangeRatio: args?.minChangeRatio,
        label: typeof args?.label === 'string' && args.label.trim() ? args.label.trim() : undefined,
      })
      value.label = watcher.label
      value.region = watcher.rect
      value.intervalSec = watcher.intervalSec
      value.everyFrame = watcher.always
      value.maxFrames = watcher.maxPushes
      return value
    },
  }

  ctx.effect(() => {
    const disposers = [
      ctx.tools.register(captureTool),
      ctx.tools.register(pickTool),
      ctx.tools.register(regionsTool),
      ctx.tools.register(watchTool),
    ]
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // ignore double dispose
        }
      }
      for (const watcher of [...watchers.values()]) stopWatcher(watcher)
      engine.dispose()
    }
  })

  // The command shows up in the "/" menu, which is the composer-side button: no
  // client bundle, no RPC bridge, and the shot still reaches the model as a
  // normal user message.
  const logBoot = (entry) => {
    void (async () => {
      try {
        await appendFile(join(stateRoot(), 'boot.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), version: PLUGIN_VERSION, ...entry })}\n`)
      } catch {
        // diagnostics only
      }
    })()
  }

  const registerLookCommand = (scope) => {
    try {
      if (typeof scope?.commands?.register !== 'function') {
        logBoot({ phase: 'commands-missing' })
        return
      }
      scope.commands.register({
        definitionId: 'dsh-screen-sense',
        name: 'look',
        description: '框选屏幕区域，把这一块直接作为消息发进对话（可带预设名）',
        handler: async (invocation) => {
          const name = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
          try {
            const text = await runLook(invocation, { name })
            return { kind: 'success', text }
          } catch (error) {
            const message = String(error?.message ?? error)
            if (/cancel|timed out|timeout/i.test(message)) return { kind: 'error', text: '已取消取景' }
            return { kind: 'error', text: message }
          }
        },
      })
      scope.commands.register({
        definitionId: 'dsh-screen-sense',
        name: 'watch',
        description: '持续观察一块固定区域：画面一变就自动把新截图发进对话（/watch <预设名|x,y,w,h> [秒] [every]，/watch stop [名字]）',
        handler: async (invocation) => {
          try {
            const text = await runWatch(invocation, invocation?.rawInput)
            return { kind: 'success', text }
          } catch (error) {
            return { kind: 'error', text: String(error?.message ?? error) }
          }
        },
      })
      logBoot({ phase: 'command-registered', command: 'look,watch' })
    } catch (error) {
      logBoot({ phase: 'command-failed', error: String(error?.message ?? error) })
      // a host without the commands service keeps the three tools working
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], registerLookCommand)
  } else {
    registerLookCommand({ commands: ctx.get?.('commands') })
  }
}
