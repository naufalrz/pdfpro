# Mengubah foto HEIC/HEIF menjadi JPG, atau PNG bila transparan, dengan pembaca gambar milik Windows.
# Pembaca itu dipasang terpisah dari Microsoft Store, jadi belum tentu ada di komputer ini.
#
# Masukan: satu baris JSON per foto lewat stdin, sampai stdin ditutup
#   { id, from, to, maxEdge, maxPixels }     to = tujuan tanpa ekstensi; maxEdge 0 = ukuran asli
# Keluaran: satu baris JSON per foto
#   { id, path, width, height }              ukuran asli fotonya sesudah tegak, walau hasilnya diperkecil
#   { id, large, width, height }             melebihi maxPixels, jadi tidak dibuka
#   { id, code, heif, hevc }                 gagal; heif dan hevc = pembacanya ada atau tidak
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$Decoder = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$Encoder = [Windows.Graphics.Imaging.BitmapEncoder, Windows.Graphics, ContentType = WindowsRuntime]
$Picture = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics, ContentType = WindowsRuntime]
$Hevc = '{43564548-0000-0010-8000-00AA00389B71}'

function Send-Event($data) {
    [Console]::Out.WriteLine((ConvertTo-Json $data -Compress))
    [Console]::Out.Flush()
}

# PowerShell 5 tidak bisa menunggu pekerjaan WinRT secara langsung.
$tasks = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
$taskOf = $tasks | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
$taskOfAction = $tasks | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
function Wait-Result($operation, [type]$type) {
    $taskOf.MakeGenericMethod($type).Invoke($null, @($operation)).GetAwaiter().GetResult()
}
function Wait-Action($operation) {
    $null = $taskOfAction.Invoke($null, @($operation)).GetAwaiter().GetResult()
}
function Open-Stream($file) {
    [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($file)
}

function Test-Heif {
    foreach ($codec in $Decoder::GetDecoderInformationEnumerator()) {
        if ($codec.CodecId -eq $Decoder::HeifDecoderId) { return $true }
    }
    return $false
}

function Test-Hevc {
    try {
        $query = [Windows.Media.Core.CodecQuery, Windows.Media.Core, ContentType = WindowsRuntime]::new()
        $info = [Windows.Media.Core.CodecInfo, Windows.Media.Core, ContentType = WindowsRuntime]
        $list = [System.Collections.Generic.IReadOnlyList``1].MakeGenericType($info)
        return @(Wait-Result $query.FindAllAsync('Video', 'Decoder', $Hevc) $list).Count -gt 0
    }
    catch {
        return $true # Windows tidak bisa ditanya, jadi jangan menuduh pembacanya tidak ada
    }
}

function Convert-Photo($job) {
    $source = [System.IO.File]::Open($job.from, 'Open', 'Read', 'ReadWrite, Delete')
    $target = $null
    try {
        $photo = Wait-Result $Decoder::CreateAsync((Open-Stream $source)) $Decoder
        $size = @{ width = [int]$photo.OrientedPixelWidth; height = [int]$photo.OrientedPixelHeight }
        if ([double]$size.width * $size.height -gt $job.maxPixels) { return @{ large = $true } + $size }

        $scaling = [Windows.Graphics.Imaging.BitmapTransform, Windows.Graphics, ContentType = WindowsRuntime]::new()
        $longest = [Math]::Max($size.width, $size.height)
        if ($job.maxEdge -gt 0 -and $longest -gt $job.maxEdge) {
            $scale = $job.maxEdge / $longest
            $scaling.InterpolationMode = 'Fant'
            $scaling.ScaledWidth = [Math]::Max(1, [Math]::Round($photo.PixelWidth * $scale))
            $scaling.ScaledHeight = [Math]::Max(1, [Math]::Round($photo.PixelHeight * $scale))
        }
        # Pembaca HEIF menegakkan fotonya sendiri dan melaporkan arahnya sudah normal. Pembaca lain yang tidak begitu
        # melaporkan arah aslinya, dan baru di sinilah fotonya ditegakkan. Jadi putarannya selalu tepat sekali.
        $opaque = $photo.BitmapAlphaMode -eq 'Ignore'
        $alpha = if ($opaque) { 'Ignore' } else { 'Premultiplied' }
        $pixels = Wait-Result $photo.GetSoftwareBitmapAsync('Bgra8', $alpha, $scaling, 'RespectExifOrientation', 'ColorManageToSRgb') $Picture

        $path = $job.to + $(if ($opaque) { '.jpg' } else { '.png' })
        $target = [System.IO.File]::Create($path)
        $format = if ($opaque) { $Encoder::JpegEncoderId } else { $Encoder::PngEncoderId }
        $writer = Wait-Result $Encoder::CreateAsync($format, (Open-Stream $target)) $Encoder
        $writer.SetSoftwareBitmap($pixels)
        Wait-Action $writer.FlushAsync()
        $pixels.Dispose()
        return @{ path = $path } + $size
    }
    finally {
        if ($target) { $target.Dispose() }
        $source.Dispose()
    }
}

$lines = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false))
while ($null -ne ($line = $lines.ReadLine())) {
    if (-not $line.Trim()) { continue }
    $job = ConvertFrom-Json $line
    try {
        Send-Event (@{ id = $job.id } + (Convert-Photo $job))
    }
    catch {
        $code = '0x{0:X8}' -f $_.Exception.GetBaseException().HResult
        Send-Event @{ id = $job.id; code = $code; heif = (Test-Heif); hevc = (Test-Hevc) }
    }
    [GC]::Collect() # piksel foto besar jangan menumpuk sampai foto berikutnya
}
