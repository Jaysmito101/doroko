# Doroko daemon installer / updater (Windows). Re-run any time to update.
#   enroll:  $env:DOROKO_TOKEN='...'; irm <server>/install.ps1 | iex
#   update:  irm <server>/install.ps1 | iex
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.ServicePointManager]::SecurityProtocol

$Server  = '{{SERVER}}'
$Sha256  = '{{SHA256}}'
$TaskName = 'DorokoDaemon'
$Dir  = Join-Path $env:LOCALAPPDATA 'Doroko'
$Exe  = Join-Path $Dir 'doroko-daemon.exe'
$New  = Join-Path $Dir 'doroko-daemon.exe.new'
$Token = $env:DOROKO_TOKEN
$env:DOROKO_TOKEN = $null   # don't leak into child processes

if (-not [Environment]::Is64BitOperatingSystem) { throw 'Only 64-bit Windows is supported.' }
if (-not (Test-Path (Join-Path $Dir 'config.json')) -and -not $Token) {
  throw 'Not enrolled yet: generate an install command from the dashboard (it includes a one-time token).'
}

# Private install dir: only the current user may access it.
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls $Dir /inheritance:r /grant:r "${me}:(OI)(CI)F" | Out-Null

# Download and verify before touching the installed binary.
Invoke-WebRequest -UseBasicParsing -Uri "$Server/dl/windows-x64" -OutFile $New
$actual = (Get-FileHash -Algorithm SHA256 -Path $New).Hash.ToLower()
if ($actual -ne $Sha256.ToLower()) { Remove-Item -Force $New; throw "Checksum mismatch - aborting. expected $Sha256 got $actual" }

# Stop the running daemon (if any), swap binary.
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Get-Process -Name 'doroko-daemon' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 500
Move-Item -Force $New $Exe

if ($Token) {
  $env:DOROKO_TOKEN = $Token
  try { & $Exe enroll --server $Server; if ($LASTEXITCODE -ne 0) { throw 'Enrollment failed.' } }
  finally { $env:DOROKO_TOKEN = $null }
}

# Run at logon as the current user (no admin rights needed), restart on failure.
$action   = New-ScheduledTaskAction -Execute $Exe -Argument 'run' -WorkingDirectory $Dir
$trigger  = New-ScheduledTaskTrigger -AtLogOn -User $me
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host 'Doroko daemon installed and running.'
