# Doroko installer / updater (Windows). Re-run any time to update.
#   enroll:  $env:DOROKO_TOKEN='...'; irm <server>/install.ps1 | iex
#   update:  irm <server>/install.ps1 | iex
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.ServicePointManager]::SecurityProtocol

$Server   = '{{SERVER}}'
$Sha256   = '{{SHA256}}'
$TaskName = if ($env:DOROKO_TASK) { $env:DOROKO_TASK } else { 'DorokoDaemon' }   # override is for tests
$Dir      = Join-Path $env:LOCALAPPDATA 'Doroko'
$Exe      = Join-Path $Dir 'doroko.exe'
$New      = Join-Path $Dir 'doroko.exe.new'
$Launcher = Join-Path $Dir 'launch.vbs'
$Token    = $env:DOROKO_TOKEN
$env:DOROKO_TOKEN = $null   # don't leak into child processes
$Total    = 8
$n        = 0

function Step($msg) { $script:n++; Write-Host ("[{0}/{1}] {2}" -f $script:n, $Total, $msg) -ForegroundColor Cyan }
function Ok($msg)   { Write-Host "      $msg" -ForegroundColor DarkGray }

function Install-Doroko {
  Write-Host ''
  Write-Host 'Doroko installer' -ForegroundColor White
  Write-Host "Server: $Server"
  Write-Host ''

  Step 'Checking this machine'
  if (-not [Environment]::Is64BitOperatingSystem) { throw 'Only 64-bit Windows is supported.' }
  $enrolled = Test-Path (Join-Path $Dir 'config.json')
  if (-not $enrolled -and -not $Token) {
    throw 'Not enrolled yet: generate an install command from the dashboard (it includes a one-time token).'
  }
  Ok ($(if ($enrolled -and -not $Token) { 'existing installation found: updating' } else { 'new installation' }))

  Step 'Preparing a private install folder'
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  & icacls $Dir /inheritance:r /grant:r "${me}:(OI)(CI)F" | Out-Null
  Ok $Dir

  Step 'Downloading the Doroko daemon'
  $sw = [Diagnostics.Stopwatch]::StartNew()
  Invoke-WebRequest -UseBasicParsing -Uri "$Server/dl/windows-x64" -OutFile $New
  Ok ('{0:N1} MB in {1:N1}s' -f ((Get-Item $New).Length / 1MB), $sw.Elapsed.TotalSeconds)

  Step 'Verifying the download (SHA-256)'
  $actual = (Get-FileHash -Algorithm SHA256 -Path $New).Hash.ToLower()
  if ($actual -ne $Sha256.ToLower()) { Remove-Item -Force $New; throw "Checksum mismatch - aborting. expected $Sha256 got $actual" }
  Ok 'checksum matches the server build'

  Step 'Installing (and adding "doroko" to your PATH)'
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Get-Process -Name 'doroko', 'doroko-daemon' -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Milliseconds 700
  Move-Item -Force $New $Exe
  Remove-Item -Force (Join-Path $Dir 'doroko-daemon.exe') -ErrorAction SilentlyContinue   # name used by older installs
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (($userPath -split ';') -notcontains $Dir) {
    [Environment]::SetEnvironmentVariable('Path', (($userPath.TrimEnd(';') + ';' + $Dir).TrimStart(';')), 'User')
    Ok 'added to your user PATH (open a new terminal to use the "doroko" command)'
  } else { Ok 'already on your PATH' }
  if (($env:Path -split ';') -notcontains $Dir) { $env:Path += ";$Dir" }

  Step 'Enrolling this device'
  if ($Token) {
    $env:DOROKO_TOKEN = $Token
    try { & $Exe enroll --server $Server; if ($LASTEXITCODE -ne 0) { throw 'Enrollment failed (the token may have expired or been used already). Generate a new command in the dashboard.' } }
    finally { $env:DOROKO_TOKEN = $null }
  } else { Ok 'already enrolled; keeping the existing identity' }

  Step 'Setting up the background service (starts at logon, restarts after a crash)'
  # wscript runs the console binary completely hidden (no window, no flash). The launcher is also the supervisor:
  # Task Scheduler does not restart a task just because it exited non-zero, so the loop below does. It restarts the
  # daemon after any crash (with backoff) and stops only after a clean exit (0), e.g. `doroko stop` or a revoked device.
  $vbs = @'
Set sh = CreateObject("WScript.Shell")
delay = 5000
Do
  t0 = Timer
  rc = sh.Run("""__EXE__"" run", 0, True)
  If rc = 0 Then Exit Do
  If Timer - t0 > 60 Then
    delay = 5000
  Else
    delay = delay * 2
    If delay > 60000 Then delay = 60000
  End If
  WScript.Sleep delay
Loop
'@
  $vbs = $vbs.Replace('__EXE__', $Exe)
  Set-Content -Path $Launcher -Value $vbs -Encoding Unicode
  $action   = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B //Nologo `"$Launcher`"" -WorkingDirectory $Dir
  $trigger  = New-ScheduledTaskTrigger -AtLogOn -User $me
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -StartWhenAvailable
  $principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  Ok "scheduled task '$TaskName' registered"

  Step 'Starting the daemon and waiting for it to connect'
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Milliseconds 800
  & $Exe status --wait 40
  $connected = ($LASTEXITCODE -eq 0)

  Write-Host ''
  if ($connected) {
    Write-Host 'Doroko is installed and connected. The device is now online in your dashboard.' -ForegroundColor Green
  } else {
    Write-Host 'Doroko is installed, but this device has NOT connected to the server yet.' -ForegroundColor Yellow
    Write-Host ('The details above say why. To investigate:  doroko logs   (or: "{0}" logs)' -f $Exe) -ForegroundColor Yellow
  }
  Write-Host ''
  Write-Host 'Handy commands (open a new terminal first if "doroko" is not found yet):'
  Write-Host '  doroko            status; starts the daemon in the background if needed'
  Write-Host '  doroko logs -f    follow the daemon log'
  Write-Host '  doroko restart    restart it'
  Write-Host '  doroko uninstall  remove Doroko from this machine'
}

try { Install-Doroko }
catch {
  Write-Host ''
  Write-Host "Installation failed: $($_.Exception.Message)" -ForegroundColor Red
}
