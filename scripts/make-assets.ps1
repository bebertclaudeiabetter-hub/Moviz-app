# Génère les visuels de l'installateur à partir du logo du site (DA Orbite) :
# build/icon.ico (16 → 256 px), build/icon.png (512 px), build/installerSidebar.bmp (164×314),
# build/installerHeader.bmp (150×57), build/dmg-background.png (640×420).
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$app = Split-Path -Parent $PSScriptRoot
$site = Split-Path -Parent $app
$build = Join-Path $app 'build'
New-Item -ItemType Directory -Force $build | Out-Null
$logoPath = Join-Path $site 'assets\img\moviz-new.512.png'
$logo = [System.Drawing.Image]::FromFile($logoPath)

$bg = [System.Drawing.Color]::FromArgb(255, 4, 5, 10)
$bg2 = [System.Drawing.Color]::FromArgb(255, 11, 12, 19)
$accent = [System.Drawing.Color]::FromArgb(255, 124, 108, 255)
$muted = [System.Drawing.Color]::FromArgb(255, 161, 161, 178)

function New-Canvas([int]$w, [int]$h) {
  $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.InterpolationMode = 'HighQualityBicubic'
  $g.PixelOffsetMode = 'HighQuality'
  $g.TextRenderingHint = 'AntiAliasGridFit'
  return @($bmp, $g)
}

# Fond Orbite : dégradé sombre + halo de la couleur d'accent + anneau d'orbite et étoiles
function Paint-Background($g, [int]$w, [int]$h, [float]$cx, [float]$cy, [float]$radius) {
  $rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
  $lin = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, $bg2, $bg, 90)
  $g.FillRectangle($lin, $rect)
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddEllipse($cx - $radius, $cy - $radius, $radius * 2, $radius * 2)
  $glow = New-Object System.Drawing.Drawing2D.PathGradientBrush($path)
  $glow.CenterColor = [System.Drawing.Color]::FromArgb(110, 124, 108, 255)
  $glow.SurroundColors = @([System.Drawing.Color]::FromArgb(0, 124, 108, 255))
  $g.FillPath($glow, $path)
  $rng = New-Object System.Random(7)
  for ($i = 0; $i -lt [int]($w * $h / 900); $i++) {
    $a = $rng.Next(40, 150); $s = $rng.NextDouble() * 1.6 + 0.6
    $b = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb($a, 255, 255, 255))
    $g.FillEllipse($b, [float]($rng.NextDouble() * $w), [float]($rng.NextDouble() * $h), [float]$s, [float]$s)
  }
}

function Draw-Orbit($g, [float]$cx, [float]$cy, [float]$r) {
  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(40, 255, 255, 255), 1)
  $g.DrawEllipse($pen, $cx - $r, $cy - $r, $r * 2, $r * 2)
  $dot = New-Object System.Drawing.SolidBrush($accent)
  $halo = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(70, 124, 108, 255))
  $x = $cx + $r * [Math]::Cos(-0.9); $y = $cy + $r * [Math]::Sin(-0.9)
  $g.FillEllipse($halo, $x - 8, $y - 8, 16, 16)
  $g.FillEllipse($dot, $x - 4, $y - 4, 8, 8)
}

function Save-Bmp24($bmp, [string]$file) {
  $out = New-Object System.Drawing.Bitmap($bmp.Width, $bmp.Height, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($out)
  $g.DrawImage($bmp, 0, 0, $bmp.Width, $bmp.Height)
  $g.Dispose()
  $out.Save($file, [System.Drawing.Imaging.ImageFormat]::Bmp)
  $out.Dispose()
}

$font = 'Segoe UI'
try { $null = New-Object System.Drawing.Font('Segoe UI Black', 10) } catch { }

# --- Icône .ico (PNG intégrés, 16 → 256 px) ------------------------------------------------------------------------
$sizes = 16, 24, 32, 48, 64, 128, 256
$pngs = @()
foreach ($s in $sizes) {
  $c = New-Canvas $s $s; $bmp = $c[0]; $g = $c[1]
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.DrawImage($logo, 0, 0, $s, $s)
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngs += , $ms.ToArray()
  $g.Dispose(); $bmp.Dispose()
}
$ico = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ico)
$bw.Write([UInt16]0); $bw.Write([UInt16]1); $bw.Write([UInt16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $s = $sizes[$i]; $len = $pngs[$i].Length
  $bw.Write([byte]($(if ($s -ge 256) { 0 } else { $s }))); $bw.Write([byte]($(if ($s -ge 256) { 0 } else { $s })))
  $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([UInt16]1); $bw.Write([UInt16]32)
  $bw.Write([UInt32]$len); $bw.Write([UInt32]$offset)
  $offset += $len
}
foreach ($p in $pngs) { $bw.Write($p) }
$bw.Flush()
[System.IO.File]::WriteAllBytes((Join-Path $build 'icon.ico'), $ico.ToArray())
Copy-Item $logoPath (Join-Path $build 'icon.png') -Force

# --- Bandeau latéral de l'installateur (164×314) ------------------------------------------------------------------
$c = New-Canvas 164 314; $bmp = $c[0]; $g = $c[1]
Paint-Background $g 164 314 82 120 140
Draw-Orbit $g 82 118 62
$g.DrawImage($logo, 40, 76, 84, 84)
$f1 = New-Object System.Drawing.Font($font, 21, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$f2 = New-Object System.Drawing.Font($font, 11, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$fmt = New-Object System.Drawing.StringFormat; $fmt.Alignment = 'Center'
$white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
$grey = New-Object System.Drawing.SolidBrush($muted)
$g.DrawString('Moviz', $f1, $white, (New-Object System.Drawing.RectangleF(0, 198, 164, 30)), $fmt)
$g.DrawString("Films et séries`nsur ton ordinateur", $f2, $grey, (New-Object System.Drawing.RectangleF(0, 230, 164, 40)), $fmt)
$line = New-Object System.Drawing.Drawing2D.LinearGradientBrush((New-Object System.Drawing.Rectangle(30, 286, 104, 2)), [System.Drawing.Color]::FromArgb(0, 124, 108, 255), $accent, 0)
$g.FillRectangle($line, 30, 286, 52, 2)
$line2 = New-Object System.Drawing.Drawing2D.LinearGradientBrush((New-Object System.Drawing.Rectangle(82, 286, 52, 2)), $accent, [System.Drawing.Color]::FromArgb(0, 124, 108, 255), 0)
$g.FillRectangle($line2, 82, 286, 52, 2)
Save-Bmp24 $bmp (Join-Path $build 'installerSidebar.bmp')
$g.Dispose(); $bmp.Dispose()

# --- En-tête des pages de l'installateur (150×57) -----------------------------------------------------------------
$c = New-Canvas 150 57; $bmp = $c[0]; $g = $c[1]
Paint-Background $g 150 57 40 28 70
$g.DrawImage($logo, 10, 10, 37, 37)
$f3 = New-Object System.Drawing.Font($font, 17, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$g.DrawString('Moviz', $f3, $white, 52, 17)
Save-Bmp24 $bmp (Join-Path $build 'installerHeader.bmp')
$g.Dispose(); $bmp.Dispose()

# --- Fond de la fenêtre .dmg (Mac, 640×420) -----------------------------------------------------------------------
$c = New-Canvas 640 420; $bmp = $c[0]; $g = $c[1]
Paint-Background $g 640 420 320 60 330
$f4 = New-Object System.Drawing.Font($font, 26, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$f5 = New-Object System.Drawing.Font($font, 14, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$g.DrawString('Installer Moviz', $f4, $white, (New-Object System.Drawing.RectangleF(0, 48, 640, 40)), $fmt)
$g.DrawString("Glisse l'icône dans le dossier Applications", $f5, $grey, (New-Object System.Drawing.RectangleF(0, 90, 640, 24)), $fmt)
$pen = New-Object System.Drawing.Pen($accent, 3)
$pen.EndCap = 'ArrowAnchor'
$pen.DashStyle = 'Dash'
$g.DrawLine($pen, 262, 215, 378, 215)
Draw-Orbit $g 320 225 115
$bmp.Save((Join-Path $build 'dmg-background.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()

$logo.Dispose()
Write-Output "Visuels générés dans $build"
