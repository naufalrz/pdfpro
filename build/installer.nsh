; Menu klik kanan "Gabungkan di PDF Studio Pro" (program kecilnya: build/menu/PdfStudioMenu.cs).
; CLSID, nama paket, dan jenis file di bawah harus sama dengan build/menu/AppxManifest.xml dan src/main/shell-menu.js.
!define MENU_CLSID "{8C5B3E1A-6F0D-4B7E-9C52-3D1F7A2E9B64}"
!define MENU_PACKAGE_KEY "Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages\PDFStudioPro.Menu_1.0.0.0_x64__x77x46ryg8w4y"

!macro eachMenuType _DO
  !insertmacro ${_DO} ".pdf"
  !insertmacro ${_DO} ".doc"
  !insertmacro ${_DO} ".docx"
  !insertmacro ${_DO} ".rtf"
  !insertmacro ${_DO} ".odt"
  !insertmacro ${_DO} ".xls"
  !insertmacro ${_DO} ".xlsx"
  !insertmacro ${_DO} ".ods"
  !insertmacro ${_DO} ".ppt"
  !insertmacro ${_DO} ".pptx"
  !insertmacro ${_DO} ".odp"
  !insertmacro ${_DO} ".png"
  !insertmacro ${_DO} ".jpg"
  !insertmacro ${_DO} ".jpeg"
  !insertmacro ${_DO} ".bmp"
  !insertmacro ${_DO} ".gif"
  !insertmacro ${_DO} ".tif"
  !insertmacro ${_DO} ".tiff"
!macroend

; Belum tercantum di paket yang sudah ditandatangani, jadi di menu utama Windows 11 tidak ada. Karena itu perintahnya di menu
; lama tidak pernah disembunyikan. Pindahkan ke daftar di atas bila suatu saat paketnya dibuat baru.
!macro eachOldMenuType _DO
  !insertmacro ${_DO} ".webp"
  !insertmacro ${_DO} ".heic"
  !insertmacro ${_DO} ".heif"
!macroend

!macro addMenuVerb _EXT
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\${_EXT}\shell\PDFStudioPro.Combine" "" "Gabungkan di PDF Studio Pro"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\${_EXT}\shell\PDFStudioPro.Combine" "Icon" "$INSTDIR\PDF Studio Pro.exe,0"
  ; Player: satu panggilan untuk semua file terpilih, tanpa batas jumlah
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\${_EXT}\shell\PDFStudioPro.Combine" "MultiSelectModel" "Player"
  ; Tanpa ini Windows 11 menaruhnya di tempat "Buka" bila jenis file yang dipilih berbeda-beda
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\${_EXT}\shell\PDFStudioPro.Combine" "NeverDefault" ""
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\${_EXT}\shell\PDFStudioPro.Combine\command" "DelegateExecute" "${MENU_CLSID}"
!macroend

; Perintahnya sudah tampil lewat menu utama Windows 11: yang di menu lama disembunyikan supaya tidak dobel.
!macro hideMenuVerb _EXT
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\${_EXT}\shell\PDFStudioPro.Combine" "LegacyDisable" ""
!macroend

!macro removeMenuVerb _EXT
  DeleteRegKey SHCTX "Software\Classes\SystemFileAssociations\${_EXT}\shell\PDFStudioPro.Combine"
!macroend

!macro removeHiddenMenuVerb _EXT
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\${_EXT}\shell\PDFStudioPro.Combine"
!macroend

; Program kecil itu berhenti sendiri beberapa detik setelah dipakai. Bila kebetulan masih hidup, file-nya tidak bisa diganti.
!macro stopMenuHelper
  Push $0
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /IM pdf-studio-menu.exe'
  Pop $0
  Pop $0
!macroend

!macro customInit
  !insertmacro stopMenuHelper
!macroend

!macro customInstall
  ; Register PDF Studio Pro as a full Windows Default Program for .pdf files
  WriteRegStr SHCTX "Software\Classes\PDFStudioPro.Document" "" "Dokumen PDF (PDF Studio Pro)"
  WriteRegStr SHCTX "Software\Classes\PDFStudioPro.Document\DefaultIcon" "" "$INSTDIR\PDF Studio Pro.exe,0"
  WriteRegStr SHCTX "Software\Classes\PDFStudioPro.Document\shell\open" "" "Buka dengan PDF Studio Pro"
  WriteRegStr SHCTX "Software\Classes\PDFStudioPro.Document\shell\open" "Icon" "$INSTDIR\PDF Studio Pro.exe,0"
  WriteRegStr SHCTX "Software\Classes\PDFStudioPro.Document\shell\open\command" "" '"$INSTDIR\PDF Studio Pro.exe" "%1"'

  ; Register .pdf OpenWithProgids so Windows Explorer shows PDF Studio Pro in "Open With"
  WriteRegStr SHCTX "Software\Classes\.pdf\OpenWithProgids" "PDFStudioPro.Document" ""

  ; Register Capabilities & RegisteredApplications so PDF Studio Pro appears cleanly in Windows Settings -> Default Apps
  WriteRegStr SHCTX "Software\PDFStudioPro\Capabilities" "ApplicationName" "PDF Studio Pro"
  WriteRegStr SHCTX "Software\PDFStudioPro\Capabilities" "ApplicationDescription" "Pembaca, Editor Visual, Konverter Word/Excel, & Penghapus Password PDF Offline"
  WriteRegStr SHCTX "Software\PDFStudioPro\Capabilities\FileAssociations" ".pdf" "PDFStudioPro.Document"
  WriteRegStr SHCTX "Software\RegisteredApplications" "PDF Studio Pro" "Software\PDFStudioPro\Capabilities"

  ; Klik kanan: gabungkan semua file terpilih
  WriteRegStr SHCTX "Software\Classes\CLSID\${MENU_CLSID}" "" "Gabungkan di PDF Studio Pro"
  WriteRegStr SHCTX "Software\Classes\CLSID\${MENU_CLSID}\LocalServer32" "" '"$INSTDIR\resources\menu\pdf-studio-menu.exe"'
  !insertmacro eachMenuType addMenuVerb
  !insertmacro eachOldMenuType addMenuVerb
  Push $0
  ReadRegStr $0 HKCU "${MENU_PACKAGE_KEY}" "PackageID"
  ${if} $0 != ""
    !insertmacro eachMenuType hideMenuVerb
  ${endif}
  Pop $0

  ; Notify Windows Shell to refresh file associations & icons immediately
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  DeleteRegValue SHCTX "Software\RegisteredApplications" "PDF Studio Pro"
  DeleteRegKey SHCTX "Software\PDFStudioPro"
  DeleteRegValue SHCTX "Software\Classes\.pdf\OpenWithProgids" "PDFStudioPro.Document"
  DeleteRegKey SHCTX "Software\Classes\PDFStudioPro.Document"

  !insertmacro stopMenuHelper
  !insertmacro eachMenuType removeMenuVerb
  !insertmacro eachOldMenuType removeMenuVerb
  DeleteRegKey SHCTX "Software\Classes\CLSID\${MENU_CLSID}"
  ; Saat diperbarui, pendaftaran di menu utama Windows 11 dibiarkan: alamat programnya tetap sama.
  ${ifNot} ${isUpdated}
    !insertmacro eachMenuType removeHiddenMenuVerb
    Push $0
    nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Get-AppxPackage PDFStudioPro.Menu | Remove-AppxPackage"'
    Pop $0
    Pop $0
  ${endif}
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend
