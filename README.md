# dsh-screen-sense

Let the agent **see your screen** inside [DeepSeek Harness](https://github.com/deepseek-ai).

Two tools are added to the agent:

| Tool | What it does |
| --- | --- |
| `screen_capture` | Takes a screenshot (whole screen, a rectangle, or a saved region) and returns it to the model **as an image**. |
| `screen_regions` | Saves / lists / removes named regions so the same part of the screen can be watched across turns. |

Typical uses: "look at my screen — what error is this?", "read the numbers in
this window", "watch this chart area again in a minute", "did the dialog
change?".

## Install

```bash
# from this repository folder
dsh plugin install .
```

or add the package to your profile and insert the bundle patch:

```yaml
- insert:
    - id: screen-sense
      name: dsh-screen-sense
      config: {}
```

Restart the app (or reload the profile) and the two tools show up for the
agent. No settings page, no client bundle — it is a host-only plugin.

## Usage

```
screen_capture region="full"
screen_capture region="120,80,900,600" scale=0.6
screen_capture region="chart" delayMs=800 format=jpeg quality=75
screen_regions action="set" name="chart" region="120,80,900,600" note="trading window"
screen_regions action="list"
```

Every capture is written to disk:

- default folder: `<DSH home>/screen-sense/shots/`
  (on Windows usually `C:\Users\<you>\.dsh\screen-sense\shots`)
- `savePath` overrides it with an absolute path

The returned image is also attached to the conversation, so the model sees it
directly when the active model supports image input. If it does not, the tool
still works and returns the file path plus the geometry.

## How the picture is taken

1. **Electron path** (normal inside the app): `desktopCapturer` grabs the
   primary display at **physical pixel** resolution, so HiDPI screens are
   sharp. Cropping and resizing happen in-process with `nativeImage`.
2. **Windows fallback** (plain Node host): a small GDI PowerShell script,
   spawned per capture. It is deliberately minimal — scripts that combine
   screen grabs with P/Invoke DPI calls are routinely blocked by antivirus
   software (AMSI reports "This script contains malicious content"). It still
   honours `scale` and `format`, and on HiDPI displays it captures the scaled
   desktop (logical pixels) rather than the physical framebuffer.
3. **macOS / Linux fallback**: `screencapture`, `grim`, `maim` or ImageMagick.

## Coordinates

`region` uses logical pixels (the same numbers Windows itself reports, i.e. the
display size divided by the scaling factor) from the top-left of the virtual
desktop:

- `"full"` — the whole primary display
- `"x,y,width,height"` — a rectangle; `"120,80,900,600"` is also accepted
- `"<name>"` — a region previously saved with `screen_regions`

Coordinates stay valid whichever path took the picture, so a region saved with
one fallback does not shift when the app later uses another. On the Electron
path the crop is mapped to physical pixels before saving, so the returned image
keeps full HiDPI sharpness while the geometry reported back stays logical.

A good workflow for a new region: capture `full`, ask the model where the area
is, save it with `screen_regions`, then capture that region from then on.

## Configuration

```yaml
- insert:
    - id: screen-sense
      name: dsh-screen-sense
      config:
        keepShots: 40      # how many timestamped shots to keep (1-500)
        defaultScale: 1    # default downscale for screen_capture (0.1-1)
        emitImages: true   # false = return the file path only
```

## Privacy

Screenshots are real pictures of your desktop and are written to disk and, when
image input is available, sent to the model provider with the request. Only
capture when you asked for it; delete the shots folder if you want to clear the
history:

```powershell
Remove-Item "$env:USERPROFILE\.dsh\screen-sense\shots" -Recurse -Force
```

## Requirements

- DeepSeek Harness with the Cordis plugin loader (host bundle support)
- Node.js >= 20
- Windows 10/11, macOS 13+, or a Linux desktop with a screenshot tool

## Development

The engine lives in `lib/capture.js`; presets in `lib/presets.js`; the tool
definitions in `index.js`. No build step, no dependencies.

## License

MIT
