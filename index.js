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

import { ScreenCapture } from './lib/capture.js'
import { PresetStore, stateRoot } from './lib/presets.js'

export const name = 'screen-sense'
export const inject = ['tools']

const PLUGIN_VERSION = '0.4.0'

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

  ctx.effect(() => {
    const disposers = [
      ctx.tools.register(captureTool),
      ctx.tools.register(pickTool),
      ctx.tools.register(regionsTool),
    ]
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // ignore double dispose
        }
      }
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
      logBoot({ phase: 'command-registered', command: 'look' })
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
