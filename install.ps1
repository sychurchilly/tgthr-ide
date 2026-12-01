# Installs TGTHR on Windows.
#
#   irm https://raw.githubusercontent.com/sychurchilly/tgthr-ide/main/install.ps1 | iex
#
# It finds the newest release on GitHub, downloads the installer for this computer (Intel/AMD or
# Arm), checks the download against the checksum GitHub publishes for it, and starts the installer.
# Nothing else is changed on the computer. The source of this script is in the project's repository.

$ErrorActionPreference = 'Stop'
$repo = 'sychurchilly/tgthr-ide'

try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

# Which build: a 64-bit Arm computer reports ARM64 here, even from an x64 PowerShell.
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$want = if ($arch -eq 'ARM64') { 'arm64' } elseif ($arch -eq 'AMD64') { 'x64' } else { $null }
if (-not $want) { throw "TGTHR needs 64-bit Windows (this computer reports '$arch')." }

Write-Host 'Looking for the newest TGTHR release...'
$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -Headers @{ 'User-Agent' = 'tgthr-install'; 'Accept' = 'application/vnd.github+json' }
$asset = $release.assets | Where-Object { $_.name -like "*-win-$want.exe" } | Select-Object -First 1
if (-not $asset) { throw "No Windows installer for $want was found in release $($release.tag_name)." }

$folder = Join-Path ([IO.Path]::GetTempPath()) 'tgthr-install'
New-Item -ItemType Directory -Force -Path $folder | Out-Null
$file = Join-Path $folder $asset.name
$mb = [math]::Round($asset.size / 1MB)
Write-Host "Downloading $($asset.name) ($mb MB)..."
$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
if (Test-Path $curl) {
  & $curl -L --fail --retry 3 --progress-bar -o $file $asset.browser_download_url
  if ($LASTEXITCODE -ne 0) { throw 'The download did not finish. Check the internet connection and run the command again.' }
} else {
  $ProgressPreference = 'SilentlyContinue' # the progress display makes this many times slower
  Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $file -UseBasicParsing
}

# The checksum GitHub recorded when the file was published.
if ($asset.digest -match '^sha256:([0-9a-fA-F]{64})$') {
  $expected = $Matches[1].ToLower()
  $actual = (Get-FileHash -Path $file -Algorithm SHA256).Hash.ToLower()
  if ($actual -ne $expected) { Remove-Item -Force $file; throw 'The download does not match the published file, so it was deleted. Run the command again.' }
  Write-Host 'Download checked against the published file.'
} elseif ((Get-Item $file).Length -ne $asset.size) {
  Remove-Item -Force $file; throw 'The download is incomplete. Run the command again.'
}

if ($env:TGTHR_INSTALL_DRYRUN) { Write-Host "Dry run: the installer is at $file and was not started."; return }

Write-Host "Starting the TGTHR $($release.tag_name) installer..."
Start-Process -FilePath $file -Wait
Remove-Item -Force $file -ErrorAction SilentlyContinue
Write-Host 'Done. TGTHR is in the Start menu.'
