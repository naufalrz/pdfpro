@echo off
title PDF Unlocker Desktop
cd /d "%~dp0"

if not exist "node_modules\electron\dist\electron.exe" (
  echo Dependensi belum terpasang. Menjalankan npm install...
  call npm.cmd install
  if errorlevel 1 (
    echo Gagal menginstal dependensi. Pastikan Node.js terpasang dan koneksi internet aktif.
    pause
    exit /b 1
  )
)

start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
exit /b 0
