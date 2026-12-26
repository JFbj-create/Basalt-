param([string]$RuntimeArchive = '')
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
if ((Test-Path -LiteralPath (Join-Path $projectRoot 'node\node.exe')) -and (Test-Path -LiteralPath (Join-Path $projectRoot 'harness\lib\bin.js'))) { return }
$manifest = Get-Content -LiteralPath (Join-Path $projectRoot 'runtime-manifest.json') -Raw | ConvertFrom-Json
$temporary = [string]::IsNullOrEmpty($RuntimeArchive)
if ($temporary) {
  $RuntimeArchive = Join-Path ([IO.Path]::GetTempPath()) ('basalt-runtime-' + [guid]::NewGuid().ToString('N') + '.zip')
  $downloaded = $false
  foreach ($url in @('https://gh-proxy.com/' + $manifest.url, $manifest.url)) {
    & curl.exe --fail --location --connect-timeout 20 --max-time 1800 --retry 1 --output $RuntimeArchive $url
    if ($LASTEXITCODE -eq 0 -and (Get-FileHash -LiteralPath $RuntimeArchive -Algorithm SHA256).Hash.ToLowerInvariant() -eq $manifest.sha256) { $downloaded = $true; break }
  }
  if (!$downloaded) { throw 'Cannot download and verify the runtime. Pass -RuntimeArchive with the release runtime ZIP.' }
}
try {
  if ((Get-FileHash -LiteralPath $RuntimeArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $manifest.sha256) { throw 'Runtime SHA-256 mismatch' }
  Expand-Archive -LiteralPath $RuntimeArchive -DestinationPath $projectRoot -Force
  if (!(Test-Path -LiteralPath (Join-Path $projectRoot 'harness\lib\bin.js'))) { throw 'Runtime archive is incomplete' }
} finally { if ($temporary) { Remove-Item -LiteralPath $RuntimeArchive -Force -ErrorAction SilentlyContinue } }
