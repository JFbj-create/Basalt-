# These functions affect only the build process and its children.
function Assert-BasaltBuildPath([string]$Path) {
  $full=[IO.Path]::GetFullPath($Path)
  if(!$full.StartsWith('F:\balast\',[StringComparison]::OrdinalIgnoreCase) -or $full -match '["\r\n$]'){throw "Build paths must be below F:\balast: $full"}
  return $full
}
function Enter-BasaltBuildEnvironment([string]$Directory) {
  $temp=Join-Path (Assert-BasaltBuildPath $Directory) 'temp'
  New-Item -ItemType Directory -Path $temp -Force | Out-Null
  $state=@{TEMP=$env:TEMP;TMP=$env:TMP;TMPDIR=$env:TMPDIR;PYTHONDONTWRITEBYTECODE=$env:PYTHONDONTWRITEBYTECODE}
  $env:TEMP=$temp;$env:TMP=$temp;$env:TMPDIR=$temp;$env:PYTHONDONTWRITEBYTECODE='1'
  return $state
}
function Exit-BasaltBuildEnvironment($State) {
  foreach($name in $State.Keys){[Environment]::SetEnvironmentVariable($name,$State[$name],'Process')}
}
function Remove-BasaltBuildDirectory([string]$Path,[string]$Parent) {
  $full=Assert-BasaltBuildPath $Path
  $root=(Assert-BasaltBuildPath $Parent).TrimEnd('\')+'\'
  if(!$full.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)){throw "Cleanup escaped build directory: $full"}
  if(Test-Path -LiteralPath $full){Remove-Item -LiteralPath $full -Recurse -Force}
}
function Copy-BasaltBuildTree([string]$Source,[string]$Destination) {
  if(!(Test-Path -LiteralPath $Source -PathType Container)){throw "Missing payload directory: $Source"}
  $target=Assert-BasaltBuildPath $Destination
  Write-Host "Staging runtime: $Source"
  New-Item -ItemType Directory -Path $target -Force | Out-Null
  & robocopy.exe $Source $target /E /MT:16 /XJ /R:1 /W:1 /NFL /NDL /NJH /NJS /NP /XD __pycache__ .pytest_cache .mypy_cache .ruff_cache .git /XF *.pyc *.pyo *.pdb *.obj | Out-Null
  if($LASTEXITCODE -ge 8){throw "Payload staging failed: $Source (robocopy $LASTEXITCODE)"}
}
