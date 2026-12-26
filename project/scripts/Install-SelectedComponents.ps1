param(
  [Parameter(Mandatory=$true)][string]$InstallRoot,
  [string]$Selected='',
  [string]$ResourceDirectory='',
  [string]$ManifestFile='',
  [switch]$PlanOnly,
  [string]$ProgressFile=''
)
$ErrorActionPreference='Stop'
if(!$ResourceDirectory){$ResourceDirectory=$PSScriptRoot}
if(!$ManifestFile){$ManifestFile=Join-Path $PSScriptRoot 'compact-components.json'}
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
$env:PSModulePath=(Join-Path $PSHOME 'Modules')+';'+$env:PSModulePath
Import-Module (Join-Path $PSScriptRoot 'ToolInventory.psm1') -Force -DisableNameChecking
Add-Type -Path (Join-Path $ResourceDirectory 'InstallerOperations.dll')
$taskRoot=[IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
if($taskRoot -eq [IO.Path]::GetPathRoot($taskRoot).TrimEnd('\') -or $taskRoot -match '["\r\n]'){throw 'Choose a dedicated application directory.'}
$taskManifest=Get-Content -LiteralPath $ManifestFile -Raw -Encoding UTF8 | ConvertFrom-Json
$taskIds=@($Selected.Split(',') | ForEach-Object {$_.Trim()} | Where-Object {$_} | Select-Object -Unique)
if($taskIds -contains 'msvc' -and $taskIds -contains 'vscommunity'){$taskIds=@('vscommunity')+@($taskIds | Where-Object {$_ -ne 'vscommunity'})}
$taskInventory=@(Get-BasaltToolInventory -InstallRoot $taskRoot)
$taskReport=[ordered]@{version='0.2.46';root=$taskRoot;selected=$taskIds;components=@();success=$false;rebootRequired=$false;startedAt=[DateTime]::UtcNow.ToString('o')}
$taskTools=Join-Path $taskRoot 'tools'
function Save-Report {
  if(!$PlanOnly -and (Test-Path -LiteralPath $taskTools)) {
    $reportPath=Join-Path $taskTools 'installation-report.json'
    [IO.File]::WriteAllText(($reportPath+'.tmp'),($taskReport | ConvertTo-Json -Depth 8),[Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath ($reportPath+'.tmp') -Destination $reportPath -Force
  }
}
$script:taskStepIndex=0;$script:taskStepCount=0;$script:taskAssetIndex=0;$script:taskAssetCount=1;$script:taskCurrentId='';$script:taskDisplayPath=$taskRoot
function Write-SetupEvent($Value) {
  $line=$Value | ConvertTo-Json -Compress
  [Console]::WriteLine($line)
  if($ProgressFile){$bytes=[Text.UTF8Encoding]::new($false).GetBytes($line+"`n");$stream=[IO.File]::Open($ProgressFile,[IO.FileMode]::Append,[IO.FileAccess]::Write,[IO.FileShare]::ReadWrite);try{$stream.Write($bytes,0,$bytes.Length)}finally{$stream.Dispose()}}
}
function Emit([string]$Message,[string]$State='progress',[string]$Id='') {
  Write-SetupEvent @{state=$State;id=$Id;message=$Message;path=$script:taskDisplayPath;step=$script:taskStepIndex;steps=$script:taskStepCount}
}
$taskProgress=[Action[SetupProgress]]{
  param($value)
  $phase=switch($value.Phase){'download'{'正在下载'}'connecting'{'正在测试下载源速度'}'extract'{'正在解压'}'assemble'{'正在合并下载分段'}'verify'{'正在校验'}default{'正在安装'}}
  $percent=if($value.Total -gt 0){$value.Percent}else{$null}
  Write-SetupEvent @{state=$value.Phase;id=$script:taskCurrentId;message=($phase+'：'+$value.File);path=$value.Path;bytes=$value.Bytes;total=$value.Total;speed=$value.Speed;percent=$percent;step=$script:taskStepIndex;steps=$script:taskStepCount;asset=$script:taskAssetIndex;assets=$script:taskAssetCount}
}
function Asset-Hash([string]$Path) {
  $stream=[IO.File]::OpenRead($Path);$hash=[Security.Cryptography.SHA256]::Create()
  try {return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-','').ToLowerInvariant()}finally{$stream.Dispose();$hash.Dispose()}
}
function Under-Root([string]$Relative) {
  if([IO.Path]::IsPathRooted($Relative) -or $Relative -match '(^|[/\\])\.\.([/\\]|$)|[\x00:\r\n]'){throw 'Unsafe component target.'}
  $value=[IO.Path]::GetFullPath((Join-Path $taskRoot $Relative))
  if(!$value.StartsWith($taskRoot+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Component target escaped application root.'}
  return $value
}
function Invoke-Tool([string]$Program,[string[]]$ToolArgs,[int]$Timeout=7200000) {
  $start=New-Object Diagnostics.ProcessStartInfo
  $start.FileName=$Program;$start.Arguments=($ToolArgs | ForEach-Object {'"'+$_.Replace('"','\"')+'"'}) -join ' '
  $start.UseShellExecute=$false;$start.CreateNoWindow=$true;$start.RedirectStandardOutput=$true;$start.RedirectStandardError=$true
  $process=New-Object Diagnostics.Process;$process.StartInfo=$start
  try {
    [void]$process.Start();$stdout=$process.StandardOutput.ReadToEndAsync();$stderr=$process.StandardError.ReadToEndAsync()
    $clock=[Diagnostics.Stopwatch]::StartNew()
    while(!$process.WaitForExit(500)) {
      if($clock.ElapsedMilliseconds -ge $Timeout){try{$process.Kill()}catch{};throw '组件安装超时。'}
      if([IO.Path]::GetFileName($Program) -match '^vs_'){Emit ("微软组件正在安装，已等待 "+[int]$clock.Elapsed.TotalSeconds+' 秒') 'install' $script:taskCurrentId}
    }
    if($process.ExitCode -notin @(0,3010)){throw "Component command failed ($($process.ExitCode)): $($stderr.Result) $($stdout.Result)"}
    if($process.ExitCode -eq 3010){$script:taskReport.rebootRequired=$true}
    return $stdout.Result
  } finally {$process.Dispose()}
}
function Verified-Asset($Asset) {
  if($Asset.sha256 -notmatch '^[a-fA-F0-9]{64}$' -or $Asset.name -ne [IO.Path]::GetFileName($Asset.name)){throw 'Invalid pinned component asset.'}
  if($Asset.PSObject.Properties['embedded']) {
    $candidate=Join-Path $ResourceDirectory $Asset.embedded
    if(!(Test-Path -LiteralPath $candidate)){throw "安装包缺少组件资源：$($Asset.name)"}
    if((Get-Item -LiteralPath $candidate).Length -ne $Asset.size -or (Asset-Hash $candidate) -ne $Asset.sha256){throw "包内组件大小或校验值不匹配：$($Asset.name)"}
    return $candidate
  }
  if($Asset.url -notmatch '^https://(github\.com|static\.rust-lang\.org|developer\.download\.nvidia\.com|download\.visualstudio\.microsoft\.com)/'){throw 'Unapproved component download origin.'}
  $cache=Under-Root 'tools\.setup\downloads'
  New-Item -ItemType Directory -Path $cache -Force | Out-Null
  $candidate=Join-Path $cache $Asset.name
  if(Test-Path -LiteralPath $candidate){if((Asset-Hash $candidate) -eq $Asset.sha256){return $candidate}}
  $urls=@($Asset.url)
  if($Asset.url.StartsWith('https://github.com/')){$urls=@(('https://gh-proxy.org/'+$Asset.url),('https://gh-proxy.com/'+$Asset.url),$Asset.url)}
  try {
      [InstallerOperations]::Download([string[]]$urls,$candidate,[long]$Asset.size,$taskProgress)
      $details=Get-Item -LiteralPath ($candidate+'.part')
      if($Asset.size -gt 0 -and $details.Length -ne $Asset.size){throw 'Component size mismatch.'}
      if((Asset-Hash $details.FullName) -ne $Asset.sha256){throw 'Component SHA-256 mismatch.'}
      Move-Item -LiteralPath $details.FullName -Destination $candidate -Force
      [InstallerOperations]::ClearSegments($candidate)
      return $candidate
  } catch {
    if($_.Exception.Message -match 'SHA-256|size mismatch'){[InstallerOperations]::ClearSegments($candidate);Remove-Item -LiteralPath ($candidate+'.part') -Force -ErrorAction SilentlyContinue}
    throw "组件下载失败：$($Asset.name)。$($_.Exception.Message)"
  }
}
function Expand-CheckedZip([string]$Archive,[string]$Destination,[bool]$StripRoot=$false) {
  [InstallerOperations]::ExtractZip($Archive,$Destination,$StripRoot,$StripRoot,$script:taskDisplayPath,$taskProgress)
}
function Merge-Component([string]$From,[string]$To) {
  if(!(Test-Path -LiteralPath $To)){[IO.Directory]::CreateDirectory((Split-Path $To -Parent)) | Out-Null;[IO.Directory]::Move($From,$To);return}
  New-Item -ItemType Directory -Path $To -Force | Out-Null
  & robocopy.exe $From $To /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
  if($LASTEXITCODE -ge 8){throw 'Component extraction copy failed.'}
}
function Get-InstalledOnlineEngine([string]$Id) {
  $node=Under-Root 'node\node.exe'
  $manager=Under-Root 'host\server\basalt-engines.mjs'
  if(!(Test-Path -LiteralPath $node -PathType Leaf) -or !(Test-Path -LiteralPath $manager -PathType Leaf)){return $null}
  # Only a selected, runnable package counts. Recursive EXE discovery can pick
  # up another engine or a partially extracted download.
  $probe=@'
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [root, id] = process.argv.slice(1), bundledRoot = join(root, 'engines'), directory = join(bundledRoot, '.managed');
const read = file => { try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } };
const selected = [read(join(directory, 'engines.json')).configs?.[id]?.executable, read(join(bundledRoot, 'installed-components.json'))[id]]
  .filter(value => typeof value === 'string' && value);
if (!selected.length) process.exit(0);
const { createEngineManager, verifyEngineOptions } = await import(pathToFileURL(join(root, 'host', 'server', 'basalt-engines.mjs')).href);
const manager = createEngineManager({ directory, bundledRoot });
try {
  const program = manager.executable(id);
  if (program && selected.some(value => resolve(value).toLowerCase() === resolve(program).toLowerCase()) && statSync(program).isFile()) {
    await verifyEngineOptions(id, program, manager.config(id));
    process.stdout.write(JSON.stringify({ id, installed: true, path: program }));
  }
} finally { manager.close(); }
'@
  try {
    $result=Invoke-Tool $node @('--input-type=module','-e',$probe,$taskRoot,$Id) 180000 | ConvertFrom-Json
    if($result.id -eq $Id -and $result.installed -is [bool] -and $result.installed -and (Test-Path -LiteralPath $result.path -PathType Leaf)){return $result}
  } catch { }
  return $null
}
try {
  foreach($id in $taskIds){if(!@($taskManifest.components | Where-Object {$_.id -eq $id}).Count){throw "Unknown selected component: $id"}}
  $plan=@()
  foreach($id in $taskIds) {
    $component=$taskManifest.components | Where-Object {$_.id -eq $id} | Select-Object -First 1
    if($component.PSObject.Properties['unavailableReason']){throw [string]$component.unavailableReason}
    $existing=$taskInventory | Where-Object {$_.id -eq $id -and $_.installed} | Select-Object -First 1
    if($component.kind -eq 'engine-online'){$existing=Get-InstalledOnlineEngine $id}
    elseif(!$existing -and $component.kind -ne 'comfy-online' -and $component.PSObject.Properties['engine']) {
      $program=switch($id){'powerinfer'{'server.exe'}'ollama'{'ollama.exe'}'koboldcpp'{'koboldcpp.exe'}'radiance'{'radiance.exe'}'comfyui'{'python.exe'}default{'llama-server.exe'}}
      $local=Get-ChildItem -LiteralPath (Under-Root $component.target) -Filter $program -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
      if(!$local -and $id -in @('ollama','koboldcpp')){$local=Get-Command $program -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1}
      if($local){$existing=@{id=$id;path=$(if($local.PSObject.Properties['FullName']){$local.FullName}else{$local.Source})}}
    }
    $plan+=@{id=$id;name=$component.name;action=$(if($existing){'skip-existing'}elseif($component.bundled){'extract-bundled'}else{'download-install'});path=$(if($existing){$existing.path}else{Under-Root $component.target});downloadBytes=$(if($existing){0}else{$component.downloadBytes})}
  }
  if($PlanOnly){@{root=$taskRoot;plan=$plan;networkRequired=@($plan | Where-Object {$_.action -eq 'download-install'}).Count -gt 0} | ConvertTo-Json -Depth 8;exit 0}
  New-Item -ItemType Directory -Path $taskTools -Force | Out-Null
  Save-Report
  if($taskManifest.PSObject.Properties['requiredAssets']) {
    foreach($required in $taskManifest.requiredAssets) {
      # Only the hash-pinned desktop overlay may replace the root launcher.
      # Component destinations still cannot escape their application subfolder.
      $destination=if($required.id -eq 'desktop-release-fix' -and $required.target -eq '.'){$taskRoot}else{Under-Root $required.target}
      $trigger=if($required.PSObject.Properties['requires']){Under-Root $required.requires}else{Join-Path $destination 'server.exe'}
      if(!(Test-Path -LiteralPath $trigger)){continue}
      $archive=Verified-Asset $required
      Expand-CheckedZip $archive $destination $false
    }
  }
  $existingEngines=@{}
  $engineFile=Under-Root 'engines\installed-components.json'
  if(Test-Path -LiteralPath $engineFile){try{foreach($entry in (Get-Content -LiteralPath $engineFile -Raw | ConvertFrom-Json).PSObject.Properties){$existingEngines[$entry.Name]=$entry.Value}}catch{}}
  $script:taskStepCount=$plan.Count
  foreach($step in $plan) {
    $script:taskStepIndex++;$script:taskCurrentId=$step.id
    $component=$taskManifest.components | Where-Object {$_.id -eq $step.id} | Select-Object -First 1
    $script:taskDisplayPath=Under-Root $component.target
    $stage=$null
    try {
    if($step.action -eq 'skip-existing'){Emit "已安装，跳过：$($component.name)" 'skipped' $step.id;$taskReport.components+=@{id=$step.id;name=$component.name;status='skipped-existing';path=$step.path};if($component.PSObject.Properties['engine']){$existingEngines[$step.id]=$step.path};continue}
    # Recheck immediately before work: another installer may have finished since
    # the selection page was shown. No duplicate tool installation is needed.
    $latest=if($component.kind -eq 'engine-online'){Get-InstalledOnlineEngine $step.id}else{Get-BasaltToolInventory -InstallRoot $taskRoot -OnlyIds @($step.id) | Where-Object {$_.installed} | Select-Object -First 1}
    if($latest){Emit "已安装，跳过：$($component.name)" 'skipped' $step.id;$taskReport.components+=@{id=$step.id;name=$component.name;status='skipped-existing';path=$latest.path};if($component.PSObject.Properties['engine']){$existingEngines[$step.id]=$latest.path};continue}
    Emit "正在安装：$($component.name)" 'install' $step.id
    if($component.kind -eq 'engine-online') {
      $taskNode=Under-Root 'node\node.exe'
      $taskEngineInstaller=Under-Root 'host\server\install-optional-engine.mjs'
      if(!(Test-Path -LiteralPath $taskNode -PathType Leaf) -or !(Test-Path -LiteralPath $taskEngineInstaller -PathType Leaf)){throw '推理引擎在线安装模块缺失，请先完成客户端核心文件安装。'}
      $taskEngineError=''
      $taskEngineStderr=''
      $taskEngineLog=Under-Root ('tools\.setup\'+$step.id+'-install.stderr.log')
      New-Item -ItemType Directory -Path (Split-Path $taskEngineLog) -Force | Out-Null
      [IO.File]::WriteAllText($taskEngineLog,'',[Text.UTF8Encoding]::new($false))
      $taskPreviousErrorAction=$ErrorActionPreference
      try {
      # Windows PowerShell wraps native stderr in ErrorRecord; retain it without
      # aborting the JSON stream before the child can report its actual failure.
      $ErrorActionPreference='Continue'
      & $taskNode $taskEngineInstaller $taskRoot $step.id 2>&1 | ForEach-Object {
        if($_ -is [Management.Automation.ErrorRecord]){
          $taskEngineStderr=($taskEngineStderr+[string]$_+"`n")
          if($taskEngineStderr.Length -gt 16384){$taskEngineStderr=$taskEngineStderr.Substring($taskEngineStderr.Length-16384)}
          [IO.File]::AppendAllText($taskEngineLog,([string]$_+"`n"),[Text.UTF8Encoding]::new($false))
        } else {
        try {
          $taskEvent=$_ | ConvertFrom-Json
          if($taskEvent.state -in @('error','failed') -and $taskEvent.message){$taskEngineError=[string]$taskEvent.message}
          Write-SetupEvent @{state=[string]$taskEvent.state;id=$step.id;message=[string]$taskEvent.message;path=[string]$taskEvent.path;percent=[int]$taskEvent.percent;step=$script:taskStepIndex;steps=$script:taskStepCount}
        } catch {}
        }
      }
      $taskEngineExitCode=$LASTEXITCODE
      } finally {$ErrorActionPreference=$taskPreviousErrorAction}
      if($taskEngineExitCode -ne 0 -or $taskEngineError){
        if(!$taskEngineError){$taskEngineError=$taskEngineStderr.Trim()}
        if(!$taskEngineError){$taskEngineError='子安装程序退出码：'+$taskEngineExitCode}
        throw ('推理引擎安装失败：'+$component.name+'。'+$taskEngineError)
      }
      $taskInstalled=Get-InstalledOnlineEngine $step.id
      if(!$taskInstalled){throw ('推理引擎未通过安装后验证：'+$component.name)}
      $taskPointers=Get-Content -LiteralPath $engineFile -Raw -Encoding UTF8 | ConvertFrom-Json
      foreach($taskEntry in $taskPointers.PSObject.Properties){$existingEngines[$taskEntry.Name]=$taskEntry.Value}
      $taskReport.components+=@{id=$step.id;name=$component.name;status='installed';path=$existingEngines[$step.id]}
      continue
    }
    if($component.kind -eq 'comfy-online') {
      $node=Under-Root 'node\node.exe'
      $installer=Under-Root 'host\server\basalt-comfy-install.mjs'
      if(!(Test-Path -LiteralPath $node) -or !(Test-Path -LiteralPath $installer)){throw 'ComfyUI 在线安装模块缺失，请先完成客户端核心文件安装。'}
      $comfyLog=Under-Root 'tools\.setup\comfy-install.log'
      New-Item -ItemType Directory -Path (Split-Path $comfyLog) -Force | Out-Null
      & $node $installer (Under-Root $component.target) 'nvidia-cu126' 2> $comfyLog | ForEach-Object {
        try {
          $p=$_ | ConvertFrom-Json
          if($p.PSObject.Properties['downloaded']){$taskComfyState='download'}else{$taskComfyState='install'}
          $taskComfyEvent=@{state=$taskComfyState;id='comfyui';message=[string]$p.message;path=[string]$p.path;percent=[int]$p.percent;step=$script:taskStepIndex;steps=$script:taskStepCount}
          if($p.PSObject.Properties['downloaded']){$taskComfyEvent.bytes=$p.downloaded}
          if($p.PSObject.Properties['total']){$taskComfyEvent.total=$p.total}
          if($p.PSObject.Properties['speed']){$taskComfyEvent.speed=$p.speed}
          Write-SetupEvent $taskComfyEvent
        } catch { }
      }
      if($LASTEXITCODE -ne 0){throw ('ComfyUI 在线安装失败：'+(Get-Content -LiteralPath $comfyLog -Raw -Encoding UTF8))}
      $pointer=Get-Content -LiteralPath (Join-Path (Under-Root $component.target) 'current.json') -Raw -Encoding UTF8 | ConvertFrom-Json
      $taskReport.components+=@{id=$step.id;name=$component.name;status='installed';path=$pointer.root;version=$pointer.version}
      $existingEngines['comfyui']=Join-Path $pointer.root 'python_embeded\python.exe'
      Emit 'ComfyUI 已安装。模型本体、VAE 与文本编码器可在软件中添加。' 'done' 'comfyui'
      continue
    }

    $destination=Under-Root $component.target
    $stage=Under-Root ('tools\.setup\staging\'+$component.id+'-'+[guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $stage -Force | Out-Null
    $script:taskAssetIndex=0;$script:taskAssetCount=@($component.assets).Count
    foreach($asset in $component.assets) {
      $script:taskAssetIndex++
      $archive=Verified-Asset $asset
      if($component.kind -in @('zip','zip-components')){
        if($asset.PSObject.Properties['stripRoot'] -and $asset.stripRoot) {
          $part=Join-Path $stage 'payload';Expand-CheckedZip $archive $part $true
          $licenses=Join-Path $part ('licenses\'+$asset.id);New-Item -ItemType Directory -Path $licenses -Force | Out-Null
          Get-ChildItem -LiteralPath $part -File | Where-Object {$_.Name -match 'license|eula'} | Copy-Item -Destination $licenses -Force
        } else {Expand-CheckedZip $archive $stage $false}
      }
      elseif($component.kind -eq 'exe-copy'){Copy-Item -LiteralPath $archive -Destination (Join-Path $stage 'koboldcpp.exe') -Force}
      elseif($component.kind -eq 'rust-components') {
        $unpack=Join-Path $stage $asset.rustPackage
        New-Item -ItemType Directory -Path $unpack -Force | Out-Null
        $listing=Invoke-Tool 'tar.exe' @('-tJf',$archive)
        if($listing -split "`n" | Where-Object {$_ -match '(^[/\\]|^[A-Za-z]:|(^|[/\\])\.\.([/\\]|$))'}){throw 'Unsafe Rust archive path.'}
        $verbose=Invoke-Tool 'tar.exe' @('-tvJf',$archive)
        if($verbose -split "`n" | Where-Object {$_ -and $_ -notmatch '^[-d]'}){throw 'Rust package contains unsupported links.'}
        [void](Invoke-Tool 'tar.exe' @('-xJf',$archive,'-C',$unpack))
        $packageRoot=Get-ChildItem -LiteralPath $unpack -Directory | Select-Object -First 1
        $payload=Get-ChildItem -LiteralPath $packageRoot.FullName -Directory | Where-Object {$_.Name -eq $asset.rustPackage -or $_.Name.StartsWith($asset.rustPackage+'-')} | Select-Object -First 1
        if(!$payload){throw 'Rust package payload is missing.'}
        Merge-Component $payload.FullName (Join-Path $stage 'payload')
      }
      elseif($component.kind -eq 'visual-studio') {
        $signature=Get-AuthenticodeSignature -FilePath $archive
        if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Microsoft Corporation'){throw 'Visual Studio installer signature verification failed.'}
        [void](Invoke-Tool $archive @('--quiet','--wait','--norestart','--installPath',$destination,'--add',$component.workload,'--includeRecommended','--locale','zh-CN'))
      } else {throw 'Unknown component installation method.'}
    }
    if($component.kind -eq 'rust-components'){Merge-Component (Join-Path $stage 'payload') $destination}
    if($component.kind -in @('zip','zip-components','exe-copy')){
      if(@($component.assets | Where-Object {$_.PSObject.Properties['stripRoot'] -and $_.stripRoot}).Count -gt 0) {
        $licenses=Join-Path $stage 'licenses';if(Test-Path -LiteralPath $licenses){Merge-Component $licenses (Join-Path $stage 'payload\licenses')}
        Merge-Component (Join-Path $stage 'payload') $destination
      } else {Merge-Component $stage $destination}
    }
    $verified=Get-BasaltToolInventory -InstallRoot $taskRoot -OnlyIds @($component.id) | Where-Object {$_.installed} | Select-Object -First 1
    if(!$component.PSObject.Properties['engine'] -and !$verified){throw "Component did not pass post-install verification: $($component.name)"}
    if($component.PSObject.Properties['engine']) {
      $program=switch($step.id){'powerinfer'{'server.exe'}'ollama'{'ollama.exe'}'koboldcpp'{'koboldcpp.exe'}'radiance'{'radiance.exe'}'comfyui'{'python.exe'}default{'llama-server.exe'}}
      $engine=Get-ChildItem -LiteralPath $destination -Filter $program -Recurse -File | Select-Object -First 1
      if(!$engine){throw 'Installed engine executable was not found.'}
      [void](Invoke-Tool $engine.FullName @('--help') 180000)
      $existingEngines[$step.id]=$engine.FullName
    }
    $taskReport.components+=@{id=$component.id;name=$component.name;status='installed';path=$destination}
    Emit "安装完成：$($component.name)" 'done' $component.id
    } catch {
      $taskReport.components+=@{id=$step.id;name=$component.name;status='failed';error=$_.Exception.Message}
      Emit ("安装失败："+$component.name+'。'+$_.Exception.Message) 'component-error' $step.id
    } finally {
      if($stage -and (Test-Path -LiteralPath $stage)) {
        $stagingRoot=(Under-Root 'tools\.setup\staging')+'\'
        if([IO.Path]::GetFullPath($stage).StartsWith($stagingRoot,[StringComparison]::OrdinalIgnoreCase)){
          try{Remove-Item -LiteralPath ('\\?\'+[IO.Path]::GetFullPath($stage)) -Recurse -Force -ErrorAction Stop}
          catch{Emit ("临时文件暂未清理："+$stage) 'warning' $step.id}
        }
      }
      Save-Report
    }
  }
  Save-BasaltToolInventory -InstallRoot $taskRoot -Tools @(Get-BasaltToolInventory -InstallRoot $taskRoot)
  New-Item -ItemType Directory -Path (Split-Path $engineFile) -Force | Out-Null
  [IO.File]::WriteAllText($engineFile,($existingEngines | ConvertTo-Json -Depth 4),[Text.UTF8Encoding]::new($false))
  $failed=@($taskReport.components | Where-Object {$_.status -eq 'failed'})
  if($failed.Count){throw ("以下组件安装失败："+(($failed | ForEach-Object {$_.name}) -join '、')+"。其他组件已继续处理，详情见 tools\installation-report.json。")}
  $taskReport.success=$true
  Emit '所选组件安装完成。' 'complete'
} catch {$taskReport.error=$_.Exception.Message;Emit $_.Exception.Message 'error';exit 1}
finally {
  $taskReport.finishedAt=[DateTime]::UtcNow.ToString('o')
  Save-Report
}
