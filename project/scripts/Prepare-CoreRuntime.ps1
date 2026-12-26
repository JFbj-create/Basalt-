param(
  [Parameter(Mandatory=$true)][string]$RuntimeDirectory,
  [Parameter(Mandatory=$true)][string]$CandidateDeploymentFile,
  [string]$CMakeCacheFile='F:\balast\work\dynamic-kv-build\CMakeCache.txt'
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Build-Environment.ps1')
$runtime=Assert-BasaltBuildPath $RuntimeDirectory
$deployment=Get-Content -LiteralPath $CandidateDeploymentFile -Raw -Encoding UTF8 | ConvertFrom-Json
$cache=Get-Content -LiteralPath $CMakeCacheFile -Raw
if($cache -notmatch '(?m)^CMAKE_CUDA_ARCHITECTURES:[^=]+=([^\r\n]+)'){throw 'Candidate CUDA architecture provenance is missing.'}
$architectures=@($Matches[1].Trim().Split(';'))
if(($architectures -join ';') -ne '120'){throw 'Revalidate candidate hardware support before changing the sm120 build recipe.'}
if($deployment.sha256 -notmatch '^[a-fA-F0-9]{64}$' -or @($deployment.probes | Where-Object {$_.passed -eq $true}).Count -lt 2){throw 'Candidate deployment must include its hash and successful version/help probes.'}
$main=Join-Path $runtime 'bin\basalt.exe'
$original=Join-Path $runtime 'bin\basalt-upstream.exe'
$candidateSource=$null
foreach($source in @((Join-Path $runtime 'bin\basalt-dynamic-kv.exe'),$main,$deployment.source,$deployment.destination)) {
  if((Test-Path -LiteralPath $source -PathType Leaf) -and (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant() -eq $deployment.sha256.ToLowerInvariant()){$candidateSource=$source;break}
}
if(!$candidateSource){throw 'No candidate matches the verified deployment hash.'}
$candidateHash=$deployment.sha256.ToLowerInvariant()
if(Test-Path -LiteralPath $original){$originalHash=(Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash.ToLowerInvariant()}
else {
  $originalSource=if((Get-FileHash -LiteralPath $main -Algorithm SHA256).Hash.ToLowerInvariant() -ne $candidateHash){$main}else{$deployment.originalExecutable}
  $originalHash=(Get-FileHash -LiteralPath $originalSource -Algorithm SHA256).Hash.ToLowerInvariant()
  Copy-Item -LiteralPath $originalSource -Destination $original -Force
}
if((Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash.ToLowerInvariant() -ne $originalHash){throw 'Preserved upstream executable hash mismatch.'}
if([IO.Path]::GetFullPath($candidateSource) -ne [IO.Path]::GetFullPath($main)){Copy-Item -LiteralPath $candidateSource -Destination $main -Force}
if((Get-FileHash -LiteralPath $main -Algorithm SHA256).Hash.ToLowerInvariant() -ne $candidateHash){throw 'Staged default executable hash mismatch.'}
$duplicate=Join-Path $runtime 'bin\basalt-dynamic-kv.exe'
if(Test-Path -LiteralPath $duplicate){
  if((Get-FileHash -LiteralPath $duplicate -Algorithm SHA256).Hash.ToLowerInvariant() -ne $candidateHash){throw 'Unexpected extra candidate executable; inspect before removal.'}
  Remove-Item -LiteralPath $duplicate -Force
}
$receipt=[ordered]@{schema=1;defaultExecutable='bin/basalt.exe';sha256=$candidateHash;upstreamExecutable='bin/basalt-upstream.exe';upstreamSha256=$originalHash;cudaArchitectures=$architectures;hardware='NVIDIA Blackwell sm120 / Windows x64; not a universal GPU build';architectureEvidence=@{file=$CMakeCacheFile;sha256=(Get-FileHash -LiteralPath $CMakeCacheFile -Algorithm SHA256).Hash.ToLowerInvariant()};upstreamDocumentedHardware='Windows x64 Blackwell sm120 (bundled README.md)';incompatibleDevices='Use llama.cpp or the separately selected Ada/Ampere branch. Hardware routing is owned by the host.';deploymentRecord=$CandidateDeploymentFile;source=$deployment.source;sourceFiles=$deployment.sourceFiles;probes=$deployment.probes;note='Local candidate build. Upstream metadata is preserved verbatim; no commit is inferred.'}
[IO.File]::WriteAllText((Join-Path $runtime 'build-origin-receipt.json'),($receipt | ConvertTo-Json -Depth 10),[Text.UTF8Encoding]::new($false))
$receipt | ConvertTo-Json -Depth 10
