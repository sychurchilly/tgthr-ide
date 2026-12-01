# Installs TGTHR on Windows.
#
#   irm https://raw.githubusercontent.com/sychurchilly/tgthr-ide/main/install.ps1 | iex
#
# It finds the newest release on GitHub, downloads the installer for this computer (Intel/AMD or
# Arm), checks the download against the checksum GitHub publishes for it, and starts the installer.
# Nothing else is changed on the computer. The source of this script is in the project's repository.
#
# Note: running the installer signs TGTHR out of any AI plans (a fresh install always starts signed
# out). To update without signing out, use Settings > Updates inside TGTHR.

& {
  $ErrorActionPreference = 'Stop'   # inside this block only: your own session's settings are left alone
  $repo = 'sychurchilly/tgthr-ide'

  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

  # The computer's real processor. (The PROCESSOR_ARCHITECTURE of this window can say AMD64 on an Arm
  # computer when the terminal is an Intel program, so the system's own record is asked first.)
  $arch = $null
  try { $arch = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' -ErrorAction Stop).PROCESSOR_ARCHITECTURE } catch { }
  if (-not $arch) { $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE } }
  $want = if ($arch -eq 'ARM64') { 'arm64' } elseif ($arch -eq 'AMD64') { 'x64' } else { $null }
  if (-not $want) { throw "TGTHR needs 64-bit Windows (this computer reports '$arch')." }

  Write-Host 'Looking for the newest TGTHR release...'
  try {
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -Headers @{ 'User-Agent' = 'tgthr-install'; 'Accept' = 'application/vnd.github+json' }
  } catch {
    $code = 0; try { $code = [int]$_.Exception.Response.StatusCode } catch { }
    if ($code -eq 403 -or $code -eq 429) { throw 'GitHub is limiting requests from this network right now. Try again in a few minutes.' }
    throw 'Could not reach GitHub. Check the internet connection and try again.'
  }
  $asset = $release.assets | Where-Object { $_.name -like "*-win-$want.exe" } | Select-Object -First 1
  if (-not $asset) { throw "Release $($release.tag_name) has no Windows installer for $want yet. If it was published in the last few minutes, try again shortly." }

  $folder = Join-Path ([IO.Path]::GetTempPath()) 'tgthr-install'
  if (Test-Path $folder) { Remove-Item -Recurse -Force $folder -ErrorAction SilentlyContinue }   # leftovers from an earlier try
  New-Item -ItemType Directory -Force -Path $folder | Out-Null
  $file = Join-Path $folder $asset.name
  try {
    $mb = [math]::Round($asset.size / 1MB)
    Write-Host "Downloading $($asset.name) ($mb MB)..."
    $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
    $got = $false
    if (Test-Path $curl) {
      & $curl -L --fail --retry 3 --progress-bar -o $file $asset.browser_download_url
      $got = ($LASTEXITCODE -eq 0)
    }
    if (-not $got) {
      # No curl, or it could not get through (it does not use the Windows proxy settings): use PowerShell's own download.
      $old = $ProgressPreference
      $ProgressPreference = 'SilentlyContinue'   # the progress display makes this many times slower
      try { Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $file -UseBasicParsing }
      catch { throw 'The download did not finish. Check the internet connection and run the command again.' }
      finally { $ProgressPreference = $old }
    }

    # The checksum GitHub recorded when the file was published.
    if ($asset.digest -match '^sha256:([0-9a-fA-F]{64})$') {
      $expected = $Matches[1].ToLower()
      $actual = (Get-FileHash -Path $file -Algorithm SHA256).Hash.ToLower()
      if ($actual -ne $expected) { throw 'The download does not match the published file, so it was deleted. Run the command again.' }
      Write-Host 'Download checked against the published file.'
    } elseif ((Get-Item $file).Length -ne $asset.size) {
      throw 'The download is incomplete. Run the command again.'
    }

    if ($env:TGTHR_INSTALL_DRYRUN) { Write-Host "Dry run: $($asset.name) was downloaded and checked, and the installer was not started."; return }

    Write-Host "Starting the TGTHR $($release.tag_name) installer..."
    $p = Start-Process -FilePath $file -Wait -PassThru
    if ($p.ExitCode -eq 0) { Write-Host 'Done. TGTHR is in the Start menu.' }
    else { Write-Host 'The installer was closed before it finished. Run the command again to install TGTHR.' }
  } finally {
    Remove-Item -Recurse -Force $folder -ErrorAction SilentlyContinue
  }
}
