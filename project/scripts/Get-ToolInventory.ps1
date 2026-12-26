param([Parameter(Mandatory=$true)][string]$InstallRoot,[string]$OutputFile='')
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Import-Module (Join-Path $PSScriptRoot 'ToolInventory.psm1') -Force -DisableNameChecking
$rows=@(Get-BasaltToolInventory -InstallRoot $InstallRoot)
$manifest=Join-Path $PSScriptRoot 'compact-components.json'
if(Test-Path -LiteralPath $manifest) {
  foreach($component in (Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json).components) {
    if(!$component.PSObject.Properties['engine']){continue}
    $program=switch($component.id){'powerinfer'{'server.exe'}'ollama'{'ollama.exe'}'koboldcpp'{'koboldcpp.exe'}'radiance'{'radiance.exe'}default{'llama-server.exe'}}
    $target=Join-Path $InstallRoot $component.target
    $found=Get-ChildItem -LiteralPath $target -Recurse -File -Filter $program -ErrorAction SilentlyContinue | Select-Object -First 1
    $path=if($found){$found.FullName}else{''}
    if(!$path -and $component.id -in @('ollama','koboldcpp')){$command=Get-Command $program -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1;if($command){$path=$command.Source}}
    $rows+=[pscustomobject]@{id=$component.id;name=$component.name;installed=[bool]$path;path=$path;root=$target;status=$(if($path){'installed-skip'}else{'not-installed'});selected=$false}
  }
}
$data=$rows | ConvertTo-Json -Depth 8
if($OutputFile){[IO.File]::WriteAllText([IO.Path]::GetFullPath($OutputFile),$data,[Text.UTF8Encoding]::new($false))}else{Write-Output $data}
