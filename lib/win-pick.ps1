# Interactive region picker for dsh-screen-sense (Windows).
#
# Shows a dim, always-on-top overlay covering the primary display and lets the
# user drag a rectangle with the mouse. The chosen rectangle is reported through
# a status file ("OK x y width height", logical pixels) and Esc reports
# "ERR cancelled".
#
# Deliberately DPI unaware and free of P/Invoke: a DPI-unaware PowerShell window
# already lives in the same logical-pixel space the rest of the plugin uses, and
# mixing P/Invoke with screen work is what gets flagged by AMSI. No screen is
# captured here at all - only a rectangle is measured.

param(
  [Parameter(Mandatory = $true)][string]$Status,
  [int]$TimeoutSec = 120
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$script:start = $null
$script:current = $null
$script:done = $false

$form = New-Object System.Windows.Forms.Form
$form.Text = 'dsh-screen-sense picker'
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Bounds = $bounds
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.BackColor = [System.Drawing.Color]::Black
$form.Opacity = 0.35
$form.Cursor = [System.Windows.Forms.Cursors]::Cross
$form.KeyPreview = $true

$writeStatus = {
  param([string]$Line)
  try {
    [System.IO.File]::WriteAllText($Status, $Line, [System.Text.Encoding]::ASCII)
  } catch {
    # nothing sensible to do here; the caller times out
  }
}

$selection = {
  if (-not $script:start -or -not $script:current) { return $null }
  $x1 = [Math]::Min($script:start.X, $script:current.X)
  $y1 = [Math]::Min($script:start.Y, $script:current.Y)
  $x2 = [Math]::Max($script:start.X, $script:current.X)
  $y2 = [Math]::Max($script:start.Y, $script:current.Y)
  return New-Object System.Drawing.Rectangle($x1, $y1, ($x2 - $x1), ($y2 - $y1))
}

$form.Add_Paint({
  param($sender, $event)
  $g = $event.Graphics
  $sel = & $selection
  if ($sel -and $sel.Width -gt 0 -and $sel.Height -gt 0) {
    $fill = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 226, 232, 240))
    $g.FillRectangle($fill, $sel)
    $fill.Dispose()
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 34, 211, 238), 2)
    $g.DrawRectangle($pen, $sel)
    $pen.Dispose()
  }
  $font = New-Object System.Drawing.Font('Segoe UI', 12)
  $brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 226, 232, 240))
  $g.DrawString('拖动鼠标框选区域  ·  Esc 取消', $font, $brush, 24, 20)
  $font.Dispose()
  $brush.Dispose()
})

$form.Add_MouseDown({
  param($sender, $event)
  if ($event.Button -ne [System.Windows.Forms.MouseButtons]::Left) { return }
  $script:start = $event.Location
  $script:current = $event.Location
  $form.Invalidate()
})

$form.Add_MouseMove({
  param($sender, $event)
  if (-not $script:start) { return }
  $script:current = $event.Location
  $form.Invalidate()
})

$form.Add_MouseUp({
  param($sender, $event)
  if (-not $script:start) { return }
  if ($event.Button -ne [System.Windows.Forms.MouseButtons]::Left) { return }
  $script:current = $event.Location
  $sel = & $selection
  $script:start = $null
  $script:current = $null
  $form.Invalidate()
  if (-not $sel -or $sel.Width -lt 8 -or $sel.Height -lt 8) {
    & $writeStatus 'ERR selection too small (drag at least 8x8 pixels)'
  } else {
    & $writeStatus ("OK {0} {1} {2} {3}" -f $sel.X, $sel.Y, $sel.Width, $sel.Height)
  }
  $script:done = $true
  $form.Close()
})

$form.Add_KeyDown({
  param($sender, $event)
  if ($event.KeyCode -eq [System.Windows.Forms.Keys]::Escape) {
    & $writeStatus 'ERR cancelled'
    $script:done = $true
    $form.Close()
  }
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.Add_Tick({
  if ($script:done) { return }
  $script:elapsed += 1
  if ($script:elapsed -ge $TimeoutSec) {
    & $writeStatus 'ERR picker timed out'
    $script:done = $true
    $form.Close()
  }
})
$script:elapsed = 0
$timer.Start()

[void]$form.ShowDialog()
$timer.Stop()
$form.Dispose()

if (-not $script:done) {
  & $writeStatus 'ERR cancelled'
}
