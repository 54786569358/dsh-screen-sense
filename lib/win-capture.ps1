param(
    [string]$Mode = 'screen',
    [int]$X = 0,
    [int]$Y = 0,
    [int]$W = 0,
    [int]$H = 0,
    [string]$Out = '',
    [string]$Status = ''
)

# Minimal GDI screen capture used when the Electron capture path is not
# available (for example in a plain Node host). Coordinates are virtual
# desktop pixels as seen by a DPI-unaware process, so on a scaled display the
# resulting image is the scaled desktop rather than the physical pixels.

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
    $bitmap.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
    [System.IO.File]::WriteAllText($Status, ('OK capture ' + $W + ' ' + $H))
    exit 0
}
catch {
    [System.IO.File]::WriteAllText($Status, ('ERR ' + $_.Exception.Message))
    exit 1
}
