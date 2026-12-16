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

  ; Notify Windows Shell to refresh file associations & icons immediately
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  DeleteRegValue SHCTX "Software\RegisteredApplications" "PDF Studio Pro"
  DeleteRegKey SHCTX "Software\PDFStudioPro"
  DeleteRegValue SHCTX "Software\Classes\.pdf\OpenWithProgids" "PDFStudioPro.Document"
  DeleteRegKey SHCTX "Software\Classes\PDFStudioPro.Document"
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend
