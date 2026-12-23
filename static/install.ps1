# Installs the openken command on Windows and checks the download before it is put in place.
#
#   irm https://openken.org/install.ps1 | iex
#
# $env:OPENKEN_VERSION         The version to install, as 0.1.0. The newest by default.
# $env:OPENKEN_INSTALL_DIR     Where openken.exe goes. ~\.local\bin by default.
# $env:OPENKEN_NO_MODIFY_PATH  Set it to leave the user's Path alone.
# $env:OPENKEN_DOWNLOAD_URL    A directory holding a release's files, in place of the release's own.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  # Windows PowerShell 5.1 starts without TLS 1.2, which GitHub requires.
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $releases = 'https://github.com/variadic-sh/homebrew-tap/releases'
  $dir = if ($env:OPENKEN_INSTALL_DIR) { $env:OPENKEN_INSTALL_DIR } else { Join-Path $HOME '.local\bin' }
  $dir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($dir)
  $version = $env:OPENKEN_VERSION -replace '^v', ''
  $base = if ($env:OPENKEN_DOWNLOAD_URL) { $env:OPENKEN_DOWNLOAD_URL.TrimEnd('/') }

  # From the system's environment: a process emulated on ARM sees AMD64 in its own.
  $arch = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' -ErrorAction SilentlyContinue).PROCESSOR_ARCHITECTURE
  if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
  $cpu = switch ($arch) {
    'AMD64' { 'x64' }
    'ARM64' { 'arm64' }
    default { throw "openken install: there is no build for $arch" }
  }
  $asset = "openken-win32-$cpu.tar.gz"

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("openken-install-" + [Guid]::NewGuid())
  New-Item -ItemType Directory -Path $tmp | Out-Null
  function Fetch($from, $name) {
    try { Invoke-WebRequest -UseBasicParsing -Uri "$from/$name" -OutFile "$tmp\$name" }
    catch { throw "openken install: cannot download $from/$name`: $($_.Exception.Message)" }
  }
  try {
    if (-not $version) {
      Fetch $(if ($base) { $base } else { "$releases/latest/download" }) 'VERSION'
      $version = (Get-Content "$tmp\VERSION" -TotalCount 1).Trim()
    }
    if (-not $base) { $base = "$releases/download/v$version" }
    Fetch $base 'SHA256SUMS'
    $expected = foreach ($line in Get-Content "$tmp\SHA256SUMS") {
      $hash, $name = $line -split '\s+', 2
      if ($name -eq $asset) { $hash }
    }
    if (-not $expected) { throw "openken install: openken $version has no build for win32-$cpu" }
    Write-Host "Downloading openken $version (win32-$cpu)"
    Fetch $base $asset
    if ((Get-FileHash -Algorithm SHA256 "$tmp\$asset").Hash -ne $expected) {
      throw "openken install: $asset does not match its checksum. Nothing was installed."
    }
    # tar.exe has come with Windows since Windows 10 1803.
    & "$env:SystemRoot\System32\tar.exe" -xzf "$tmp\$asset" -C $tmp
    if ($LASTEXITCODE -ne 0) { throw "openken install: cannot unpack $asset" }

    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $exe = Join-Path $dir 'openken.exe'
    # Windows lets a running program be renamed but not replaced or deleted, so the old one steps
    # aside, and goes at the first install or update after the last agent running it has closed.
    if (Test-Path $exe) { Move-Item $exe "$exe.$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()).old" }
    Move-Item -Force "$tmp\openken.exe" $exe
    Remove-Item -Force "$exe.*.old" -ErrorAction SilentlyContinue
    $doc = Join-Path (Split-Path -Parent $dir) 'share\doc\openken'
    New-Item -ItemType Directory -Force -Path $doc | Out-Null
    Copy-Item -Force "$tmp\LICENSES.txt" $doc
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }

  Write-Host "Installed $(& $exe --version) at $exe"
  $path = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (($path -split ';' | ForEach-Object { $_.TrimEnd('\') }) -notcontains $dir.TrimEnd('\')) {
    if ($env:OPENKEN_NO_MODIFY_PATH) {
      Write-Host "$dir is not on your Path."
    } else {
      [Environment]::SetEnvironmentVariable('Path', ((@($dir) + ($path -split ';' | Where-Object { $_ })) -join ';'), 'User')
      $env:Path = "$dir;$env:Path"
      Write-Host "Added $dir to your Path. New terminals will find openken."
    }
  }
}
