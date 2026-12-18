# Mengambil halaman dari scanner lewat Windows Image Acquisition (WIA). Pemilihan scanner, pengaturan, dan
# kemajuannya memakai jendela Windows sendiri, jadi semua scanner yang dikenal Windows bisa dipakai.
#
# Keluaran: satu baris JSON per kejadian
#   { event: 'page', path }            satu halaman tersimpan di OutDir
#   { event: 'done' }                  selesai, atau pengumpan kertas sudah kosong
#   { event: 'error', code }           kode kesalahan WIA, mis. 0x80210015 = tidak ada scanner
param([Parameter(Mandatory = $true)][string]$OutDir, [int]$First = 1)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Drawing

$ScannerDevice = 1
$BestQuality = 131072
$Bitmap = '{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}' # satu-satunya format yang wajib didukung setiap scanner
$HandlingSelect = 3088
$FromFeeder = 1
$PaperEmpty = '0x80210003'
$NotReadyYet = @('0x80210006', '0x80210007') # sibuk, memanaskan lampu
$MaxPages = 1000

function Send-Event($data) {
    [Console]::Out.WriteLine((ConvertTo-Json $data -Compress))
    [Console]::Out.Flush()
}

function Get-ErrorCode($record) {
    '0x{0:X8}' -f $record.Exception.GetBaseException().HResult
}

function Get-DeviceValue($device, [int]$id) {
    foreach ($property in $device.Properties) {
        if ($property.PropertyID -eq $id) { return [int]$property.Value }
    }
    return 0
}

# Hitam-putih disimpan tanpa kehilangan mutu; abu-abu dan warna sebagai JPEG supaya filenya wajar.
function Save-Page($image, [int]$number) {
    $raw = Join-Path $OutDir 'mentah.bmp'
    if (Test-Path -LiteralPath $raw) { Remove-Item -LiteralPath $raw -Force }
    $image.SaveFile($raw)
    $picture = [System.Drawing.Bitmap]::new($raw)
    try {
        if ($image.HorizontalResolution -gt 1 -and $image.VerticalResolution -gt 1) {
            $picture.SetResolution($image.HorizontalResolution, $image.VerticalResolution)
        }
        $base = Join-Path $OutDir "Halaman $number"
        if ($picture.PixelFormat -eq [System.Drawing.Imaging.PixelFormat]::Format1bppIndexed) {
            $path = "$base.png"
            $picture.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
        }
        else {
            $path = "$base.jpg"
            $encoder = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
            $settings = [System.Drawing.Imaging.EncoderParameters]::new(1)
            $settings.Param[0] = [System.Drawing.Imaging.EncoderParameter]::new([System.Drawing.Imaging.Encoder]::Quality, [long]88)
            $picture.Save($path, $encoder, $settings)
        }
        return $path
    }
    finally {
        $picture.Dispose()
        Remove-Item -LiteralPath $raw -Force -ErrorAction SilentlyContinue
    }
}

$pages = 0
try {
    $dialog = New-Object -ComObject WIA.CommonDialog
    $device = $dialog.ShowSelectDevice($ScannerDevice, $false, $true)
    if ($null -eq $device) { throw [System.Runtime.InteropServices.COMException]::new('', 0x80210064) }
    $items = $dialog.ShowSelectItems($device, 0, $BestQuality, $true, $true, $true)
    if ($null -eq $items -or $items.Count -lt 1) { throw [System.Runtime.InteropServices.COMException]::new('', 0x80210064) }
    $item = $items.Item(1)
    $feeder = ((Get-DeviceValue $device $HandlingSelect) -band $FromFeeder) -ne 0

    $waits = 0
    while ($pages -lt $MaxPages) {
        try {
            $image = $dialog.ShowTransfer($item, $Bitmap, $true)
        }
        catch {
            $code = Get-ErrorCode $_
            if ($code -eq $PaperEmpty -and $pages -gt 0) { break }
            if ($NotReadyYet -contains $code -and $waits -lt 15) {
                $waits++
                Start-Sleep -Milliseconds 1000
                continue
            }
            throw
        }
        if ($null -eq $image) { break }
        $waits = 0
        $pages++
        Send-Event @{ event = 'page'; path = (Save-Page $image ($First + $pages - 1)) }
        if (-not $feeder) { break }
    }
    Send-Event @{ event = 'done' }
}
catch {
    Send-Event @{ event = 'error'; code = (Get-ErrorCode $_) }
}
