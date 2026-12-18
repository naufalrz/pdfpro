# Mengekspor dokumen ke PDF lewat Microsoft Office (COM). Dipanggil oleh office-to-pdf-engine.js.
#
# Mode ekspor : -JobFile <json UTF-8>   hasil per langkah ditulis ke stdout, satu objek JSON per baris.
# Mode henti  : -KillPid <pid> -KillTicks <waktu mulai> -KillExe <nama>   mematikan instance buatan sendiri.
#
# Aturan yang tidak boleh dilanggar: pengguna bisa sedang membuka dokumennya sendiri di Word/Excel/PowerPoint.
# Proses yang sudah ada sebelum skrip ini berjalan tidak pernah ditutup, dan instance buatan sendiri pun
# dibiarkan hidup bila pengguna ternyata membuka dokumennya di sana.
#
# File ini sengaja hanya berisi ASCII: PowerShell 5.1 membaca skrip tanpa BOM sebagai ANSI.
param(
  [string]$JobFile,
  [int]$KillPid = 0,
  [string]$KillTicks,
  [string]$KillExe
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8
$stdout = New-Object System.IO.StreamWriter ([Console]::OpenStandardOutput()), $utf8
$stdout.AutoFlush = $true

function Send-Event($data) { $stdout.WriteLine((ConvertTo-Json -InputObject $data -Compress -Depth 5)) }

function Import-Win32 {
  if ('PdfStudio.Win32' -as [type]) { return }
  Add-Type -Namespace PdfStudio -Name Win32 -MemberDefinition @'
[DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr p);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
delegate bool EnumProc(IntPtr h, IntPtr p);
public static bool HasDocumentWindow(uint target) {
  bool found = false;
  EnumWindows(delegate(IntPtr h, IntPtr p) {
    uint owner; GetWindowThreadProcessId(h, out owner);
    if (owner == target && IsWindowVisible(h)) {
      var name = new System.Text.StringBuilder(64); GetClassName(h, name, 64);
      string c = name.ToString();
      if (c == "OpusApp" || c == "XLMAIN" || c == "PPTFrameClass") found = true;
    }
    return true;
  }, IntPtr.Zero);
  return found;
}
'@
}

function Get-StartTicks($process) { $process.StartTime.ToUniversalTime().Ticks.ToString() }

# ---------------------------------------------------------------------------------------------------
# MODE HENTI
# ---------------------------------------------------------------------------------------------------
if ($KillPid -gt 0) {
  $result = 'hilang'
  try {
    $p = Get-Process -Id $KillPid -ErrorAction Stop
    # PID bisa sudah dipakai ulang oleh proses lain: nama dan waktu mulainya harus persis sama.
    if ($p.ProcessName -eq $KillExe -and (Get-StartTicks $p) -eq $KillTicks) {
      Import-Win32
      if ([PdfStudio.Win32]::HasDocumentWindow([uint32]$KillPid)) { $result = 'dipakai-pengguna' }
      else { $p.Kill(); [void]$p.WaitForExit(5000); $result = 'dihentikan' }
    }
  } catch { }
  Send-Event @{ event = 'kill'; result = $result }
  exit 0
}

# ---------------------------------------------------------------------------------------------------
# MODE EKSPOR
# ---------------------------------------------------------------------------------------------------
$job = ConvertFrom-Json ([System.IO.File]::ReadAllText($JobFile, $utf8))
# Bisa berisi password dokumen, jadi tidak dibiarkan tinggal di disk.
[System.IO.File]::Delete($JobFile)
$exe = @{ Word = 'WINWORD'; Excel = 'EXCEL'; PowerPoint = 'POWERPNT' }[$job.app]
$missing = [Type]::Missing
$app = $null
$shared = $false
$saved = @{}

# Office menolak panggilan selagi sibuk (RPC_E_CALL_REJECTED / RETRYLATER); itu bukan kegagalan.
function Invoke-Com([scriptblock]$call) {
  for ($n = 0; ; $n++) {
    try { return (& $call) }
    catch {
      $e = $_.Exception
      while ($e.InnerException) { $e = $e.InnerException }
      if ($n -ge 20 -or @(-2147418111, -2147417846) -notcontains $e.HResult) { throw }
      Start-Sleep -Milliseconds 250
    }
  }
}

# Instance buatan sendiri = proses baru yang dijalankan untuk otomatisasi. Word/Excel yang dibuka
# pengguna pada saat yang sama tidak memakai argumen itu, jadi tidak tertukar.
function Find-OwnProcess($before) {
  $fresh = @(Get-Process $exe -ErrorAction SilentlyContinue | Where-Object { $before -notcontains $_.Id })
  if (-not $fresh.Count) { return @{ shared = $true; process = $null } }
  $auto = @(Get-CimInstance Win32_Process -Filter "Name='$exe.EXE'" | Where-Object { $_.CommandLine -match '(?i)[/-](automation|embedding)\b' } | ForEach-Object { [int]$_.ProcessId })
  $own = @($fresh | Where-Object { $auto -contains $_.Id })
  if ($own.Count -gt 1 -and $job.app -eq 'Excel') {
    Import-Win32
    $id = [uint32]0
    [void][PdfStudio.Win32]::GetWindowThreadProcessId([IntPtr][int]$app.Hwnd, [ref]$id)
    $own = @($own | Where-Object { $_.Id -eq [int]$id })
  }
  # Bila tetap meragukan, jangan menebak: tanpa PID, proses itu tidak akan pernah dimatikan paksa.
  if ($own.Count -eq 1) { return @{ shared = $false; process = $own[0] } }
  return @{ shared = ($auto.Count -eq 0); process = $null }
}

# Buka file asli bila aman; salin dulu bila terkunci, di jaringan, berasal dari internet, atau namanya menyulitkan Office.
function Resolve-Source($item) {
  $source = $item.filePath
  $name = [System.IO.Path]::GetFileName($source)
  $copy = $source.Length -gt 200 -or $source.StartsWith('\\') -or $name -match '[\[\]]'
  if (-not $copy) {
    try { $copy = (New-Object System.IO.DriveInfo ([System.IO.Path]::GetPathRoot($source))).DriveType -eq 'Network' } catch { $copy = $true }
  }
  if (-not $copy) {
    try { $copy = [bool](Get-Item -LiteralPath $source -Stream 'Zone.Identifier' -ErrorAction SilentlyContinue) } catch { }
  }
  if (-not $copy) {
    try { ([System.IO.File]::Open($source, 'Open', 'Read', 'None')).Dispose() } catch { $copy = $true }
  }
  if (-not $copy) { return $source }
  [void][System.IO.Directory]::CreateDirectory($item.copyDir)
  $stem = [System.IO.Path]::GetFileNameWithoutExtension($source) -replace '[\[\]]', '_'
  if ($stem.Length -gt 80) { $stem = $stem.Substring(0, 80).TrimEnd() }
  $target = Join-Path $item.copyDir ($stem + [System.IO.Path]::GetExtension($source))
  $in = New-Object System.IO.FileStream $source, 'Open', 'Read', 'ReadWrite, Delete'
  try {
    $out = [System.IO.File]::Create($target)
    try { $in.CopyTo($out) } finally { $out.Dispose() }
  } finally { $in.Dispose() }
  return $target
}

# Tanpa password yang diisi, Office menampilkan dialog yang menggantung; password asal membuatnya langsung menolak.
function Get-PasswordOrDummy($item) { if ($item.password) { [string]$item.password } else { 'x-pdf-studio-tanpa-password' } }

function Export-WordFile($item, $source, $warnings) {
  $pw = Get-PasswordOrDummy $item
  $doc = Invoke-Com { $app.Documents.Open($source, $false, $true, $false, $pw, $missing, $false, $missing, $missing, $missing, $missing, $false) }
  try {
    Send-Event @{ event = 'opened'; index = $item.index }
    try { if ($doc.Revisions.Count -gt 0) { $warnings.Add('REVISIONS') } } catch { }
    # 17 = PDF, 0 = mutu cetak, 0 = semua halaman, 0 = isi tanpa coretan; judul dijadikan bookmark, PDF bertag.
    Invoke-Com { $doc.ExportAsFixedFormat($item.outputPath, 17, $false, 0, 0, 1, 1, 0, $true, $true, 1, $true, $true, $false) }
  } finally { try { Invoke-Com { $doc.Close(0) } } catch { } }
}

function Export-ExcelFile($item, $source, $warnings) {
  $pw = Get-PasswordOrDummy $item
  $book = Invoke-Com { $app.Workbooks.Open($source, 0, $true, $missing, $pw, $missing, $true, $missing, $missing, $false, $false, $missing, $false) }
  try {
    Send-Event @{ event = 'opened'; index = $item.index }
    if ($job.paperSize -or $job.orientation) {
      foreach ($sheet in @($book.Sheets)) {
        if ($sheet.Visible -ne -1) { continue }
        # Printer bawaan bisa tidak mengenal ukuran itu, dan lembar terproteksi bisa menolak.
        try {
          if ($job.paperSize) { $sheet.PageSetup.PaperSize = [int]$job.paperSize }
          if ($job.orientation) { $sheet.PageSetup.Orientation = [int]$job.orientation }
        } catch { if (-not $warnings.Contains('PAGESETUP')) { $warnings.Add('PAGESETUP') } }
      }
    }
    Invoke-Com { $book.ExportAsFixedFormat(0, $item.outputPath, 0, $true, $false, $missing, $missing, $false) }
  } finally { try { Invoke-Com { $book.Close($false) } } catch { } }
}

function Export-PowerPointFile($item, $source, $warnings) {
  # Presentations.Open tidak punya parameter password; sintaks "path::password" adalah satu-satunya jalan.
  $target = if ($item.password) { "${source}::$($item.password)::" } else { $source }
  $deck = Invoke-Com { $app.Presentations.Open($target, -1, 0, 0) }
  try {
    Send-Event @{ event = 'opened'; index = $item.index }
    if ($deck.Slides.Count -eq 0) { throw 'EMPTY_DECK' }
    foreach ($slide in $deck.Slides) { if ($slide.SlideShowTransition.Hidden) { $warnings.Add('HIDDEN_SLIDES'); break } }
    Invoke-Com { $deck.SaveAs($item.outputPath, 32) }
  } finally { try { Invoke-Com { $deck.Close() } } catch { } }
}

function Get-OpenCount {
  switch ($job.app) {
    'Word' { $app.Documents.Count }
    'Excel' { $app.Workbooks.Count }
    'PowerPoint' { $app.Presentations.Count }
  }
}

try {
  $before = @(Get-Process $exe -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  try { $app = New-Object -ComObject "$($job.app).Application" }
  catch { Send-Event @{ event = 'fatal'; kind = 'start'; detail = $_.Exception.Message }; exit 0 }
  $own = Find-OwnProcess $before
  $shared = $own.shared
  $info = @{ event = 'app'; shared = $shared; pid = 0; ticks = ''; exe = $exe }
  if ($own.process) { $info.pid = $own.process.Id; $info.ticks = Get-StartTicks $own.process }
  Send-Event $info
  # Word dan Excel selalu membuka proses baru. Bila kali ini tidak, instance itu milik pengguna: jangan disentuh.
  if ($shared -and $job.app -ne 'PowerPoint') { Send-Event @{ event = 'fatal'; kind = 'shared'; detail = '' }; exit 0 }

  if ($shared) { foreach ($k in 'AutomationSecurity', 'DisplayAlerts') { try { $saved[$k] = $app.$k } catch { } } }
  # 3 = makro selalu dimatikan. Tanpa itu dokumen tidak boleh dibuka.
  Invoke-Com { $app.AutomationSecurity = 3 }
  switch ($job.app) {
    'Word' {
      $app.Visible = $false
      $app.DisplayAlerts = 0
      # Pilihan ini tersimpan di profil pengguna saat Word ditutup, jadi dikembalikan di akhir.
      try { $saved['UpdateLinksAtOpen'] = $app.Options.UpdateLinksAtOpen; $app.Options.UpdateLinksAtOpen = $false } catch { }
    }
    'Excel' { $app.Visible = $false; $app.DisplayAlerts = $false; $app.EnableEvents = $false; $app.ScreenUpdating = $false }
    'PowerPoint' { try { $app.DisplayAlerts = 1 } catch { } }
  }

  foreach ($item in $job.items) {
    if (Test-Path -LiteralPath $job.cancelFile) { break }
    # Aplikasi induk sudah mati: hasilnya tidak akan dipakai siapa pun.
    if ($job.parentPid -and -not (Get-Process -Id $job.parentPid -ErrorAction SilentlyContinue)) { break }
    Send-Event @{ event = 'start'; index = $item.index }
    $warnings = New-Object System.Collections.Generic.List[string]
    $stage = 'copy'
    try {
      $source = Resolve-Source $item
      $stage = 'office'
      switch ($job.app) {
        'Word' { Export-WordFile $item $source $warnings | Out-Null }
        'Excel' { Export-ExcelFile $item $source $warnings | Out-Null }
        'PowerPoint' { Export-PowerPointFile $item $source $warnings | Out-Null }
      }
      Send-Event @{ event = 'done'; index = $item.index; ok = $true; warnings = @($warnings) }
    } catch {
      $e = $_.Exception
      while ($e.InnerException) { $e = $e.InnerException }
      Send-Event @{ event = 'done'; index = $item.index; ok = $false; stage = $stage; hresult = $e.HResult; detail = $e.Message }
    }
  }
} catch {
  Send-Event @{ event = 'fatal'; kind = 'error'; detail = $_.Exception.Message }
} finally {
  if ($app) {
    $quit = $false
    if (-not $shared) {
      if ($saved.ContainsKey('UpdateLinksAtOpen')) { try { $app.Options.UpdateLinksAtOpen = $saved['UpdateLinksAtOpen'] } catch { } }
      # Masih ada dokumen terbuka = pengguna membuka filenya di instance ini. Biarkan hidup dan tampilkan.
      try {
        if ((Get-OpenCount) -eq 0) { $quit = $true }
        elseif ($job.app -ne 'PowerPoint') {
          $app.Visible = $true; $app.AutomationSecurity = 2
          if ($job.app -eq 'Word') { $app.DisplayAlerts = -1 }
          else { $app.DisplayAlerts = $true; $app.EnableEvents = $true; $app.ScreenUpdating = $true; $app.UserControl = $true }
        }
      } catch { }
      if ($quit) {
        # Word bisa ingin menyimpan Normal.dotm, padahal Word milik pengguna sedang memakainya.
        if ($job.app -eq 'Word') { try { $app.NormalTemplate.Saved = $true } catch { } }
        try { $app.Quit() } catch { $quit = $false }
      }
    } else {
      foreach ($k in $saved.Keys) { try { $app.$k = $saved[$k] } catch { } }
    }
    try { [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($app) } catch { }
    $app = $null
    [GC]::Collect(); [GC]::WaitForPendingFinalizers()
    if ($quit -and $own.process -and -not $own.process.WaitForExit(10000)) { Send-Event @{ event = 'stuck' } }
    Send-Event @{ event = 'closed'; quit = $quit }
  }
  Send-Event @{ event = 'end' }
}
