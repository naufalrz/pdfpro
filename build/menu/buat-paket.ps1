# Membuat dan menandatangani paket identitas untuk menu klik kanan utama Windows 11:
#   PdfStudioMenu.msix   paketnya: AppxManifest.xml dan logo, tanpa program
#   PdfStudioMenu.cer    sertifikat (bagian publik) yang perlu dipercaya komputer sebelum paket itu bisa dipasang
#
# Hanya perlu dijalankan lagi bila AppxManifest.xml atau logonya berubah (naikkan juga Version di sana).
# Kunci penanda tangannya dibuat saat skrip ini berjalan dan dibuang begitu selesai. Jadi sertifikat yang dipercaya
# komputer pengguna hanya pernah, dan hanya bisa, menandatangani satu paket ini. Sertifikatnya juga bukan CA,
# sehingga tidak bisa menerbitkan sertifikat lain.
#
#   powershell -File build\menu\buat-paket.ps1 -Alat <folder berisi makeappx.exe dan signtool.exe>
# Alatnya ada di Windows SDK, atau di paket NuGet Microsoft.Windows.SDK.BuildTools (bin\<versi>\x64).
param([Parameter(Mandatory)][string]$Alat, [string]$Hasil)
$ErrorActionPreference = 'Stop'
if (-not $Hasil) { $Hasil = $PSScriptRoot }

$kerja = Join-Path ([IO.Path]::GetTempPath()) "pdfpro-paket-$([guid]::NewGuid().ToString('N'))"
$isi = Join-Path $kerja 'isi'
New-Item -ItemType Directory -Force $isi | Out-Null
try {
  Copy-Item (Join-Path $PSScriptRoot 'AppxManifest.xml'), (Join-Path $PSScriptRoot 'logo-44.png'), (Join-Path $PSScriptRoot 'logo-150.png') $isi
  $manifest = [xml](Get-Content (Join-Path $isi 'AppxManifest.xml') -Raw -Encoding UTF8)
  $paket = Join-Path $kerja 'PdfStudioMenu.msix'
  # /nv: programnya memang tidak ada di dalam paket (AllowExternalContent).
  & (Join-Path $Alat 'makeappx.exe') pack /o /nv /d $isi /p $paket | Out-Null
  if ($LASTEXITCODE) { throw "makeappx gagal ($LASTEXITCODE)" }

  $kunci = [Security.Cryptography.RSA]::Create(3072)
  $permintaan = New-Object Security.Cryptography.X509Certificates.CertificateRequest($manifest.Package.Identity.Publisher, $kunci, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $permintaan.CertificateExtensions.Add((New-Object Security.Cryptography.X509Certificates.X509BasicConstraintsExtension($false, $false, 0, $true)))
  $permintaan.CertificateExtensions.Add((New-Object Security.Cryptography.X509Certificates.X509KeyUsageExtension([Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature, $true)))
  $kode = New-Object Security.Cryptography.OidCollection
  [void]$kode.Add((New-Object Security.Cryptography.Oid('1.3.6.1.5.5.7.3.3')))
  $permintaan.CertificateExtensions.Add((New-Object Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension($kode, $true)))
  $sertifikat = $permintaan.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-1), [DateTimeOffset]::UtcNow.AddYears(30))

  $sandi = [guid]::NewGuid().ToString('N')
  $pfx = Join-Path $kerja 'kunci.pfx'
  [IO.File]::WriteAllBytes($pfx, $sertifikat.Export('Pfx', $sandi))
  & (Join-Path $Alat 'signtool.exe') sign /q /fd SHA256 /f $pfx /p $sandi $paket
  if ($LASTEXITCODE) { throw "signtool gagal ($LASTEXITCODE)" }

  Copy-Item $paket (Join-Path $Hasil 'PdfStudioMenu.msix') -Force
  [IO.File]::WriteAllBytes((Join-Path $Hasil 'PdfStudioMenu.cer'), $sertifikat.Export('Cert'))
  "Paket versi $($manifest.Package.Identity.Version), sertifikat $($sertifikat.Thumbprint)"
} finally {
  if ($kunci) { $kunci.Dispose() }
  Remove-Item $kerja -Recurse -Force -ErrorAction SilentlyContinue
}
