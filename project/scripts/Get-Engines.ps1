param()
$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$root = Join-Path $project 'engines'
$manifest = Get-Content -LiteralPath (Join-Path $project 'engines-manifest.json') -Raw | ConvertFrom-Json
function Get-BasaltEngineArchive([string]$Url, [string]$Hash, [string]$Target) {
  foreach ($prefix in @('https://gh-proxy.org/', 'https://gh-proxy.com/', '')) {
    & curl.exe --fail --location --connect-timeout 20 --max-time 1800 --retry 1 --output $Target ($prefix + $Url)
    if ($LASTEXITCODE -eq 0 -and (Get-FileHash -LiteralPath $Target -Algorithm SHA256).Hash.ToLowerInvariant() -eq $Hash) { return }
  }
  throw 'Could not download and verify an engine archive.'
}
New-Item -ItemType Directory -Path $root -Force | Out-Null
foreach ($name in @('llama.cpp','strata')) {
  $engine = $manifest.engines.$name
  $program = if ($name -eq 'llama.cpp') { Join-Path $root 'llama.cpp\llama-server.exe' } else { Join-Path $root 'strata\components\engine\0.1.84-windows-x86_64-cuda-cuda13\strata.exe' }
  $archive = Join-Path ([IO.Path]::GetTempPath()) ('basalt-engine-' + [guid]::NewGuid().ToString('N') + '.zip')
  try {
    if (!(Test-Path -LiteralPath $program)) {
      Get-BasaltEngineArchive "https://github.com/$($engine.repo)/releases/download/$($engine.clientRelease)/$($engine.archive)" $engine.sha256 $archive
      if ($name -eq 'llama.cpp') { Expand-Archive -LiteralPath $archive -DestinationPath (Join-Path $root 'llama.cpp') -Force }
      else {
        $destination = Split-Path $program -Parent
        New-Item -ItemType Directory -Path $destination -Force | Out-Null
        & tar.exe -xzf $archive -C $destination
        if ($LASTEXITCODE -ne 0) { throw 'Strata engine extraction failed.' }
      }
    }
    if ($name -eq 'strata' -and !(Test-Path -LiteralPath (Join-Path $root 'strata\control\python\python.exe'))) {
      Get-BasaltEngineArchive "https://github.com/$($engine.repo)/releases/download/$($engine.clientRelease)/$($engine.controlArchive)" $engine.controlSHA256 $archive
      Expand-Archive -LiteralPath $archive -DestinationPath (Join-Path $root 'strata\control') -Force
    }
  } finally { Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue }
}
Copy-Item -LiteralPath (Join-Path $project 'third-party\llama.cpp-LICENSE.txt') -Destination (Join-Path $root 'llama.cpp\LICENSE-llama.cpp.txt') -Force
Copy-Item -LiteralPath (Join-Path $project 'engines-manifest.json') -Destination (Join-Path $root 'manifest.json') -Force
Write-Output 'Bundled engines are ready.'
