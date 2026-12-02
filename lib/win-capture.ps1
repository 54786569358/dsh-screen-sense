param(
    [string]$Mode = 'screen',
    [int]$X = 0,
    [int]$Y = 0,
    [int]$W = 0,
    [int]$H = 0,
    [double]$Scale = 1,
    [string]$Format = 'png',
    [string]$Out = '',
    [string]$Status = ''
)

# Minimal GDI screen capture used when the Electron capture path is not
# available (for example in a plain Node host). Coordinates are virtual
# desktop pixels as seen by a DPI-unaware process, so on a scaled display the
# resulting image is the scaled desktop rather than the physical pixels.
#
# Kept deliberately small: scripts that mix P/Invoke DPI calls with a screen
# grab are regularly blocked by AMSI as "malicious content", so this one only
# uses the drawing assembly.

try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing

    $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen

    if ($Mode -eq 'screen') {
        [System.IO.File]::WriteAllText($Status, ('OK screen ' + $screen.X + ' ' + $screen.Y + ' ' + $screen.Width + ' ' + $screen.Height))
        exit 0
    }

    if ($W -le 0 -or $H -le 0) {
        throw ('invalid capture size ' + $W + 'x' + $H)
    }

    $bitmap = New-Object System.Drawing.Bitmap($W, $H, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($X, $Y, 0, 0, (New-Object System.Drawing.Size($W, $H)), [System.Drawing.CopyPixelOperation]::SourceCopy)
    $graphics.Dispose()

    $final = $bitmap
    $outW = $W
    $outH = $H
    if ($Scale -lt 0.999 -and $Scale -gt 0) {
        $outW = [Math]::Max(1, [int][Math]::Round($W * $Scale))
        $outH = [Math]::Max(1, [int][Math]::Round($H * $Scale))
        $scaled = New-Object System.Drawing.Bitmap($outW, $outH, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
        $target = [System.Drawing.Graphics]::FromImage($scaled)
        $target.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $target.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $target.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $target.DrawImage($bitmap, 0, 0, $outW, $outH)
        $target.Dispose()
        $bitmap.Dispose()
        $final = $scaled
    }

    if ($Format -eq 'jpeg' -or $Format -eq 'jpg') {
        $final.Save($Out, [System.Drawing.Imaging.ImageFormat]::Jpeg)
    }
    else {
        $final.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
    }
    $final.Dispose()
    [System.IO.File]::WriteAllText($Status, ('OK capture ' + $outW + ' ' + $outH))
    exit 0
}
catch {
    [System.IO.File]::WriteAllText($Status, ('ERR ' + $_.Exception.Message))
    exit 1
}
