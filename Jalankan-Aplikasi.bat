@echo off
title PDF Studio Pro
cd /d "%~dp0"

rem Setelah kode diperbarui, isi node_modules bisa ketinggalan (misalnya Electron versi lama), dan aplikasi yang jalan dengan
rem pustaka lama bisa rusak. Pemeriksaannya memakai Node di dalam Electron, jadi tidak butuh npm maupun internet.
set "APLIKASI=%~dp0node_modules\electron\dist\electron.exe"
set "SIAP="
if exist "%APLIKASI%" (
  set "ELECTRON_RUN_AS_NODE=1"
  "%APLIKASI%" build\cek-pustaka.js && set "SIAP=ya"
)
set "ELECTRON_RUN_AS_NODE="

if not defined SIAP (
  echo Menyiapkan aplikasi. Perlu internet, dan bisa beberapa menit...
  call npm.cmd install --no-audit --no-fund
  if errorlevel 1 (
    echo Aplikasi belum bisa disiapkan. Pastikan Node.js 22.12 atau lebih baru terpasang dan internet aktif, lalu jalankan lagi file ini.
    pause
    exit /b 1
  )
)

start "" "%APLIKASI%" "%~dp0."
exit /b 0
