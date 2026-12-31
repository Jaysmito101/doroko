# Doroko installer (Windows). Approve updates in the dashboard.
#   enroll:            $env:DOROKO_TOKEN='...'; irm <server>/install.ps1 | iex
#   without a server:  $env:DOROKO_ACCOUNT='...'; irm <site>/install.ps1 | iex
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.ServicePointManager]::SecurityProtocol

$Server         = '{{SERVER}}'
$Download       = '{{DOWNLOAD}}'
$Relays         = '{{RELAYS}}'
$Sha256         = '{{SHA256}}'
$PubKeysRaw     = '{{PUBKEYS}}'
$KeyFingerprint = '{{RELEASE_FINGERPRINT}}'
$TaskName       = if ($env:DOROKO_TASK) { $env:DOROKO_TASK } else { 'DorokoDaemon' }   # override is for tests
$Dir            = Join-Path $env:LOCALAPPDATA 'Doroko'
$Exe            = Join-Path $Dir 'doroko.exe'
$Prev           = Join-Path $Dir 'doroko.prev.exe'
$New            = Join-Path $Dir 'doroko.exe.new'
$Launcher       = Join-Path $Dir 'launch.vbs'
$Token          = $env:DOROKO_TOKEN
$env:DOROKO_TOKEN = $null   # don't leak into child processes
$AccountCode = $env:DOROKO_ACCOUNT
$env:DOROKO_ACCOUNT = $null
$Alone          = -not $Token -and $AccountCode   # added through relays: connects to no server
$Total          = 9
$n              = 0

function Step($msg) { $script:n++; Write-Host ("[{0}/{1}] {2}" -f $script:n, $Total, $msg) -ForegroundColor Cyan }
function Ok($msg)   { Write-Host "      $msg" -ForegroundColor DarkGray }

function Test-Ed25519([byte[]]$Pub, [byte[]]$Msg, [byte[]]$Sig) {
  # Pure RFC 8032 Ed25519 signature verifier using built-in .NET BigInteger + SHA512 (zero external binaries)
  $cs = @'
using System;
using System.Numerics;
using System.Security.Cryptography;

public static class DorokoEd25519 {
  static readonly BigInteger P = BigInteger.Pow(2, 255) - 19;
  static readonly BigInteger L = BigInteger.Pow(2, 252) + BigInteger.Parse("27742317777372353535851937790883648493");
  static readonly BigInteger D = BigInteger.Parse("37095705934669439343138083508754565189542113879843219016388785533085940283555");
  static readonly BigInteger I = BigInteger.ModPow(2, (P - 1) / 4, P);

  static BigInteger Mod(BigInteger x) { var r = x % P; return r < 0 ? r + P : r; }
  static BigInteger Inv(BigInteger x) { return BigInteger.ModPow(Mod(x), P - 2, P); }

  static BigInteger DecodeLE(byte[] b, int off, int len) {
    var tmp = new byte[len + 1];
    Array.Copy(b, off, tmp, 0, len);
    return new BigInteger(tmp);
  }

  static BigInteger[] DecodePoint(byte[] enc) {
    BigInteger y = DecodeLE(enc, 0, 32) & ((BigInteger.One << 255) - 1);
    if (y >= P) return null;
    int sign = (enc[31] >> 7) & 1;
    BigInteger y2 = Mod(y * y);
    BigInteger u = Mod(y2 - 1);
    BigInteger v = Mod(D * y2 + 1);
    BigInteger xx = Mod(u * Inv(v));
    BigInteger x = BigInteger.ModPow(xx, (P + 3) / 8, P);
    if (Mod(v * x * x - u) != 0) {
      x = Mod(x * I);
      if (Mod(v * x * x - u) != 0) return null;
    }
    if ((int)(x & 1) != sign) x = Mod(P - x);
    return new[] { x, y, BigInteger.One, Mod(x * y) };
  }

  static BigInteger[] Add(BigInteger[] p, BigInteger[] q) {
    BigInteger a = Mod((p[1] - p[0]) * (q[1] - q[0]));
    BigInteger b = Mod((p[1] + p[0]) * (q[1] + q[0]));
    BigInteger c = Mod(p[3] * 2 * D * q[3]);
    BigInteger d = Mod(p[2] * 2 * q[2]);
    BigInteger e = b - a, f = d - c, g = d + c, h = b + a;
    return new[] { Mod(e * f), Mod(g * h), Mod(f * g), Mod(e * h) };
  }

  static BigInteger[] Mul(BigInteger[] pt, BigInteger s) {
    BigInteger[] res = new[] { BigInteger.Zero, BigInteger.One, BigInteger.One, BigInteger.Zero };
    BigInteger[] cur = pt;
    while (s > 0) {
      if ((s & 1) == 1) res = Add(res, cur);
      cur = Add(cur, cur);
      s >>= 1;
    }
    return res;
  }

  static byte[] EncodePoint(BigInteger[] p) {
    BigInteger inv = Inv(p[2]);
    BigInteger x = Mod(p[0] * inv), y = Mod(p[1] * inv);
    byte[] raw = y.ToByteArray();
    var res = new byte[32];
    Array.Copy(raw, 0, res, 0, Math.Min(raw.Length, 32));
    if ((x & 1) == 1) res[31] |= 0x80;
    return res;
  }

  public static bool Verify(byte[] pub, byte[] msg, byte[] sig) {
    if (pub.Length != 32 || sig.Length != 64) return false;
    var A = DecodePoint(pub); if (A == null) return false;
    var Rraw = new byte[32]; Array.Copy(sig, 0, Rraw, 0, 32);
    var R = DecodePoint(Rraw); if (R == null) return false;
    BigInteger s = DecodeLE(sig, 32, 32);
    if (s >= L) return false;
    byte[] kInput = new byte[64 + msg.Length];
    Array.Copy(Rraw, 0, kInput, 0, 32); Array.Copy(pub, 0, kInput, 32, 32); Array.Copy(msg, 0, kInput, 64, msg.Length);
    byte[] kh;
    using (var sha = SHA512.Create()) kh = sha.ComputeHash(kInput);
    BigInteger k = DecodeLE(kh, 0, 64) % L;
    BigInteger gx = BigInteger.Parse("15112221349535400772501151409588531511454012693041857206046113283949847762202");
    BigInteger gy = BigInteger.Parse("46316835694926478169428394003475163141307993866256225615783033603165251855960");
    var B = new[] { gx, gy, BigInteger.One, Mod(gx * gy) };
    var lhs = EncodePoint(Mul(B, s));
    var rhs = EncodePoint(Add(R, Mul(A, k)));
    for (int i = 0; i < 32; i++) if (lhs[i] != rhs[i]) return false;
    return true;
  }
}
'@
  # Keep the C# to version 5 (Windows PowerShell 5.1 compiles with it). Where BigInteger and SHA512 live differs between
  # .NET Framework (Windows PowerShell) and each .NET version (PowerShell 7+), so ask the runtime instead of naming assemblies.
  if (-not ('DorokoEd25519' -as [type])) {
    if ($PSVersionTable.PSEdition -eq 'Core') {
      $refs = @([System.Numerics.BigInteger].Assembly.GetName().Name, [System.Security.Cryptography.SHA512].Assembly.GetName().Name) | Select-Object -Unique
      Add-Type -TypeDefinition $cs -ReferencedAssemblies $refs | Out-Null
    } else { Add-Type -AssemblyName System.Numerics; Add-Type -TypeDefinition $cs -ReferencedAssemblies System.Numerics | Out-Null }
  }
  return [DorokoEd25519]::Verify($Pub, $Msg, $Sig)
}

function ConvertFrom-Hex([string]$Hex) {
  $b = New-Object byte[] ($Hex.Length / 2)
  for ($i = 0; $i -lt $b.Length; $i++) { $b[$i] = [Convert]::ToByte($Hex.Substring($i * 2, 2), 16) }
  return $b
}

function ConvertTo-CanonicalManifest($m) {
  $plats = New-Object System.Collections.Generic.List[string]
  foreach ($p in ($m.platforms.PSObject.Properties | Sort-Object Name)) {
    $v = $p.Value
    $plats.Add(('"{0}":{{"sha256":"{1}","size":{2}}}' -f $p.Name, $v.sha256.ToLower(), [long]$v.size))
  }
  $keysPart = ''
  if ($null -ne $m.keys) {
    $ks = New-Object System.Collections.Generic.List[string]
    foreach ($k in ($m.keys | Sort-Object id)) {
      $rev = if ($k.revoked -eq $true) { ',"revoked":true' } else { '' }
      $ks.Add(('{"id":"' + $k.id + '","pubHex":"' + $k.pubHex.ToLower() + '"' + $rev + '}'))
    }
    $keysPart = ',"keys":[' + ($ks -join ',') + ']'
  }
  return ('{"expiresAt":' + [long]$m.expiresAt + ',"issuedAt":' + [long]$m.issuedAt + $keysPart +
    ',"minDaemonProtocol":' + [long]$m.minDaemonProtocol + ',"platforms":{' + ($plats -join ',') +
    '},"protocol":' + [long]$m.protocol + ',"releaseSeq":' + [long]$m.releaseSeq + ',"version":"' + $m.version + '"}')
}

# Unpacks a .gz to no more than the signed size ($Max, 0: unknown). The result is checked against the signed hash afterwards.
function Expand-Build([string]$From, [string]$To, [long]$Max) {
  $in = [IO.File]::OpenRead($From)
  try {
    $z = New-Object IO.Compression.GZipStream($in, [IO.Compression.CompressionMode]::Decompress)
    $out = [IO.File]::Create($To)
    try {
      $buf = New-Object byte[] 1048576; [long]$sum = 0
      while (($r = $z.Read($buf, 0, $buf.Length)) -gt 0) {
        $sum += $r
        if ($Max -gt 0 -and $sum -gt $Max) { throw 'The download is larger than the signed release - aborting.' }
        $out.Write($buf, 0, $r)
      }
    } finally { $out.Dispose(); $z.Dispose() }
  } finally { $in.Dispose() }
}

# Prints the one-time code and waits until it was entered.
function Add-DorokoAlone {
  $extra = @(); foreach ($r in ($Relays -split ' ')) { if ($r) { $extra += '--relay'; $extra += $r } }
  & $Exe setup @extra
}

function Register-DorokoDevice {
  if ($Alone) {
    $env:DOROKO_ACCOUNT = $AccountCode
    try { & $Exe setup --prepare; if ($LASTEXITCODE -ne 0) { throw 'This device could not be set up. The error above says why.' } }
    finally { $env:DOROKO_ACCOUNT = $null }
    return
  }
  $env:DOROKO_TOKEN = $Token
  $env:DOROKO_ACCOUNT = $AccountCode
  try { & $Exe enroll --server $Server; if ($LASTEXITCODE -ne 0) { throw 'Enrollment failed. Check the error above before generating a new command in the dashboard.' } }
  finally { $env:DOROKO_TOKEN = $null; $env:DOROKO_ACCOUNT = $null }
}

function Install-Doroko {
  Write-Host ''
  Write-Host 'Doroko installer' -ForegroundColor White
  Write-Host "From: $Server"
  Write-Host "Key SHA-256: $KeyFingerprint" -ForegroundColor DarkGray
  Write-Host ''

  Step 'Checking this machine'
  if (-not [Environment]::Is64BitOperatingSystem) { throw 'Only 64-bit Windows is supported.' }
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  if ($me.IsSystem) { throw 'Do not run Doroko as SYSTEM; run as your normal user account.' }
  if (Test-Path -LiteralPath (Join-Path $Dir 'config.json')) {
    if (-not $Token -and -not $Alone) { throw 'Already enrolled. Approve updates on the device page in a trusted browser.' }
    Ok 'Already enrolled. Using the installed daemon without replacing it.'
    Register-DorokoDevice
    if ($Alone) { Add-DorokoAlone }
    return
  }
  if (-not $Token -and -not $Alone) { throw 'Generate an install command from the dashboard (it includes a one-time token).' }
  Ok 'new installation'

  Step 'Preparing a private install folder'
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  $meName = $me.Name
  & icacls $Dir /inheritance:r /grant:r "${meName}:(OI)(CI)F" | Out-Null
  Ok $Dir

  Step 'Verifying signed release manifest'
  $wantSha = $Sha256.ToLower()
  [long]$wantSize = 0
  $sigJsonRaw = $null
  $sigResp = $null
  try {
    $sigJsonRaw = (Invoke-WebRequest -UseBasicParsing -Uri "$Server/release.sig.json").Content
    if ($sigJsonRaw) { $sigResp = $sigJsonRaw | ConvertFrom-Json }
  } catch {}
  if ($null -ne $sigResp) {
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ([long]$sigResp.manifest.expiresAt -le $nowMs) { throw 'Signed release manifest has expired.' }
    $keyMap = @{}
    foreach ($pair in ($PubKeysRaw -split ';')) {
      $kv = $pair -split ':', 2
      if ($kv.Length -eq 2) { $keyMap[$kv[0]] = $kv[1] }
    }
    $pubHex = $keyMap[$sigResp.keyId]
    if (-not $pubHex) { throw "Unknown or untrusted release signing key: $($sigResp.keyId)" }
    $canon = ConvertTo-CanonicalManifest $sigResp.manifest
    $sigOk = Test-Ed25519 (ConvertFrom-Hex $pubHex) ([Text.Encoding]::UTF8.GetBytes($canon)) (ConvertFrom-Hex $sigResp.sigHex)
    if (-not $sigOk) { throw 'Ed25519 signature verification FAILED on release manifest.' }
    $platAsset = $sigResp.manifest.platforms.'windows-x64'
    if (-not $platAsset) { throw 'Signed release has no windows-x64 build.' }
    $wantSha = $platAsset.sha256.ToLower()
    $wantSize = [long]$platAsset.size
    Ok "Ed25519 signature verified ($($sigResp.keyId))"
  } else {
    if ($env:DOROKO_ALLOW_UNSIGNED_INSTALL -ne '1') { throw 'No signed release manifest (/release.sig.json); refusing unverified install.' }
    Ok 'unsigned override active (DOROKO_ALLOW_UNSIGNED_INSTALL=1)'
  }

  Step 'Downloading the Doroko daemon'
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $gz = "$New.gz"
  $packed = $false
  try { Invoke-WebRequest -UseBasicParsing -Uri "${Download}windows-x64.gz" -OutFile $gz; $packed = $true }
  catch { if ([int]$_.Exception.Response.StatusCode -ne 404) { throw } }   # a server without packed builds
  if ($packed) {
    $got = (Get-Item $gz).Length
    try { Expand-Build $gz $New $wantSize } finally { Remove-Item -Force $gz -ErrorAction SilentlyContinue }
    Ok ('{0:N1} MB received, {1:N1} MB unpacked' -f ($got / 1MB), ((Get-Item $New).Length / 1MB))
  } else { Invoke-WebRequest -UseBasicParsing -Uri "${Download}windows-x64{{EXE}}" -OutFile $New }
  Ok ('{0:N1} MB in {1:N1}s' -f ((Get-Item $New).Length / 1MB), $sw.Elapsed.TotalSeconds)

  Step 'Verifying the download (SHA-256 and size)'
  $actual = (Get-FileHash -Algorithm SHA256 -Path $New).Hash.ToLower()
  if ($actual -ne $wantSha) { Remove-Item -Force $New; throw "Checksum mismatch - aborting. expected $wantSha got $actual" }
  if ($wantSize -gt 0 -and (Get-Item $New).Length -ne $wantSize) { Remove-Item -Force $New; throw "Size mismatch - aborting." }
  Ok 'signature, checksum, and size verified'

  Step 'Installing (and adding "doroko" to your PATH)'
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Get-Process -Name 'doroko', 'doroko-daemon' -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Milliseconds 700
  if (Test-Path $Exe) { Copy-Item -Force $Exe $Prev }
  Move-Item -Force $New $Exe
  if ($sigJsonRaw) { [IO.File]::WriteAllText((Join-Path $Dir 'release.sig.json'), $sigJsonRaw, [Text.UTF8Encoding]::new($false)) }
  Remove-Item -Force (Join-Path $Dir 'doroko-daemon.exe') -ErrorAction SilentlyContinue   # name used by older installs
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (($userPath -split ';') -notcontains $Dir) {
    [Environment]::SetEnvironmentVariable('Path', (($userPath.TrimEnd(';') + ';' + $Dir).TrimStart(';')), 'User')
    Ok 'added to your user PATH (open a new terminal to use the "doroko" command)'
  } else { Ok 'already on your PATH' }
  if (($env:Path -split ';') -notcontains $Dir) { $env:Path += ";$Dir" }

  Step 'Enrolling this device'
  Register-DorokoDevice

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
  $trigger  = New-ScheduledTaskTrigger -AtLogOn -User $meName
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -StartWhenAvailable `
    -Priority 4 # the default (7) also lowers disk and memory priority: a busy PC then stalls the daemon and its connections drop
  $principal = New-ScheduledTaskPrincipal -UserId $meName -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  Ok "scheduled task '$TaskName' registered"

  if ($Alone) { Step 'Starting the daemon and adding this device to your account' } else { Step 'Starting the daemon and waiting for it to connect' }
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Milliseconds 800
  if ($Alone) { Add-DorokoAlone } else { & $Exe status --wait 40 }
  $connected = ($LASTEXITCODE -eq 0)

  Write-Host ''
  if ($Alone) {
    if ($connected) { Write-Host 'Doroko is installed.' -ForegroundColor Green }
    else { Write-Host 'Doroko is installed, but this device was NOT added yet. For a new code:  doroko setup' -ForegroundColor Yellow }
  } elseif ($connected) {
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
