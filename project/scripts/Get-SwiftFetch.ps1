param()
$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$manifest = Get-Content -LiteralPath (Join-Path $project 'swiftfetch-manifest.json') -Raw | ConvertFrom-Json
$destination = Join-Path $project 'engines\swiftfetch'
$program = Join-Path $destination 'swiftfetch.exe'
if ((Test-Path -LiteralPath $program) -and (Get-FileHash -LiteralPath $program -Algorithm SHA256).Hash.ToLowerInvariant() -eq $manifest.binarySHA256) { return }
$checkout = Join-Path $project 'work\swiftfetch-source'
if (!(Test-Path -LiteralPath (Join-Path $checkout '.git'))) {
  & git clone --no-checkout $manifest.repository $checkout
  if ($LASTEXITCODE -ne 0) { throw 'SwiftFetch source download failed.' }
}
& git -C $checkout checkout --force $manifest.commit
if ($LASTEXITCODE -ne 0) { throw 'SwiftFetch pinned commit is unavailable.' }
$actual = (& git -C $checkout rev-parse HEAD).Trim()
if ($actual -ne $manifest.commit) { throw 'SwiftFetch source revision mismatch.' }
& git -C $checkout apply (Join-Path $project $manifest.patch)
if ($LASTEXITCODE -ne 0) { throw 'SwiftFetch Basalt patch failed.' }
if ($manifest.transportPatch) {
  & git -C $checkout apply (Join-Path $project $manifest.transportPatch)
  if ($LASTEXITCODE -ne 0) { throw 'SwiftFetch transport patch failed.' }
}
$cargo = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'
$env:CARGO_BUILD_JOBS = '2'
$env:CARGO_PROFILE_RELEASE_LTO = 'thin'
$env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = '8'
Push-Location $checkout
try { & $cargo build --release --locked --bin swiftfetch; if ($LASTEXITCODE -ne 0) { throw 'SwiftFetch compilation failed.' } } finally { Pop-Location }
New-Item -ItemType Directory -Path $destination -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $checkout 'target\release\swiftfetch.exe') -Destination $program -Force
Copy-Item -LiteralPath (Join-Path $project 'swiftfetch-manifest.json') -Destination (Join-Path $destination 'BUILD.json') -Force
Write-Output 'SwiftFetch built from pinned source with the Basalt 128-connection patch.'
