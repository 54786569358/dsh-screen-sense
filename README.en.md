# dsh-screen-sense · Screen Sense

Let a DeepSeek Harness agent **actually look at the screen**: capture the whole display, one rectangle, or a region you saved once and reuse every turn.

Two tools, no runtime dependencies, no helper process inside DSH. The screenshot goes back to the model as an image block, so "what does this error mean?" no longer needs copy-paste.

Chinese documentation: [README.md](README.md)

---

## What it is for

| Situation | Without it | With it |
| --- | --- | --- |
| "What does this error say?" | User copies the text | `screen_capture` reads the window |
| "Watch this log panel" | Re-describing coordinates each turn | Save once, then `region="logs"` |
| "Where is that button?" | Guess from a description | Capture, read, give coordinates, verify |
| "It flashed by" | Too late | `delayMs=800` |

---

## Install

**Through the agent:** clone the repo, then ask the agent to install that directory as a plugin (`plugin_manager install_bundle`).

**Manually** (no pnpm or network needed):

```powershell
git clone https://github.com/54786569358/dsh-screen-sense.git D:\plugins\dsh-screen-sense
mklink /J "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-screen-sense" D:\plugins\dsh-screen-sense
# then add to %USERPROFILE%\.dsh\profiles\desktop\package.json:
#   dependencies:        "dsh-screen-sense": "file:D:/plugins/dsh-screen-sense"
#   dsh.profile.bundles: "dsh-screen-sense"
```

The profile `package.json` must be UTF-8 **without a BOM**, otherwise the plugin list fails with `Unexpected token '﻿'`. Restart after installing.

---

## Tools

### `screen_capture`

| Argument | Default | Meaning |
| --- | --- | --- |
| `region` | `"full"` | `full`, `"x,y,width,height"`, or a preset name |
| `scale` | `1` | 0.1–1 downscale before saving |
| `format` | `png` | `png` (sharp text) or `jpeg` (smaller) |
| `quality` | `82` | JPEG quality 20–100 |
| `delayMs` | `0` | Wait before capturing (menus, animations) |
| `savePath` | automatic | Absolute path; parent directories are created |

Returns the file path, the captured size, the region actually used, the screen size, the duration — and the picture itself.

### `screen_regions`

`action: list | set | remove`, plus `name`, `region` (for `set`) and an optional `note`. Up to 64 presets, stored in `~/.dsh/screen-sense/presets.json`. Names are case-insensitive when looked up.

---

## Typical flows

0. **The user starts it.** Type `/` in the composer and pick **look**, drag a rectangle, release: that area arrives in the conversation as a user message (image plus a caption with coordinates, size and file path), so the model sees it next turn. `/look logs` also saves the rectangle as the preset `logs`. Esc or 120 s of inactivity cancels cleanly.
1. **Whole screen first.** `screen_capture(scale=0.5)` to find the layout, then zoom into a rectangle.
2. **Read a panel.** `screen_capture(region="120,80,900,600", format="png")`. Smaller region, more detail per token.
3. **Watch one area across turns.** `screen_regions(set, name="chat", region="0,120,900,700")`, then `screen_capture(region="chat")` every turn. Coordinates are computed once.
4. **Catch a transient menu.** Call with `delayMs=500..1500` right after the click.
5. **Keep evidence.** `screen_capture(savePath="D:\evidence\error.png")`.
6. **Save bandwidth.** Full screen at `scale=0.5` is about 300 KB / 1.6 s here; a 600×400 region at `scale=0.5`, `jpeg`, `q=60` is about 11 KB / 0.4 s.
7. **Watch a region over time.** The plugin does not schedule anything — loop it from `schedule_create` or a normal loop. One capture per tick, report only on change.

Coordinates that fall outside the primary display are clipped, and the result says so (`clipped: true` plus the `requested` rectangle) instead of returning black padding. A rectangle that misses the screen entirely raises an error.

---

## Coordinates and displays

Logical pixels of the primary display, `0,0` at the top-left, matching what Windows shows. On a 200% display the logical screen is 1440×900 while captures come from 2880×1800 physical pixels; presets keep working if the scale factor changes. **Only the primary display is captured** today.

---

## Configuration

```yaml
- insert:
    - id: screen-sense
      name: dsh-screen-sense
      config:
        keepShots: 40      # screenshots kept in ~/.dsh/screen-sense/shots
        defaultScale: 1
        emitImages: true   # false: return only the file path
```

---

## How it captures

| Environment | Mechanism |
| --- | --- |
| Inside DSH (Electron) | `desktopCapturer` + `nativeImage.crop/resize` — no child process |
| Plain Node on Windows | Minimal GDI PowerShell script writing a status file (`stdio: 'ignore'`) |
| macOS | `screencapture -x -R` |
| Linux | `grim` / `maim` / ImageMagick `import` |

The Windows helper is deliberately minimal: combining P/Invoke DPI calls with a screen grab in one script gets flagged by AMSI as malicious content, so DPI awareness stays on the Electron side.

---

## Privacy

Captures are processed locally and go through DSH's normal attachment pipeline; nothing is uploaded by the plugin. It does not read the keyboard, does not inject input and makes no network calls. Screenshots may contain secrets — check the screen before capturing.

## License

MIT © Yan_jiang
