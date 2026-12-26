Set-StrictMode -Version 2

function Invoke-BasaltVersionProbe {
  param([string]$Program,[string[]]$Arguments)
  $start=New-Object Diagnostics.ProcessStartInfo
  $start.FileName=$Program
  $start.Arguments=($Arguments | ForEach-Object { '"'+$_.Replace('"','\"')+'"' }) -join ' '
  $start.UseShellExecute=$false; $start.CreateNoWindow=$true
  $start.RedirectStandardOutput=$true; $start.RedirectStandardError=$true
  $process=New-Object Diagnostics.Process
  $process.StartInfo=$start
  try {
    if(!$process.Start()){return $null}
    $stdout=$process.StandardOutput.ReadToEndAsync();$stderr=$process.StandardError.ReadToEndAsync()
    if(!$process.WaitForExit(12000)){try{$process.Kill()}catch{};return $null}
    $text=$stdout.Result+"`n"+$stderr.Result
    # Ollama version may return 1 when its service is stopped; its CLI version
    # still proves that a runnable local binary exists.
    if($process.ExitCode -ne 0 -and $text -notmatch 'client version'){return $null}
    return $text.Trim()
  } catch {return $null} finally {$process.Dispose()}
}

function Get-BasaltTools {
  @(
    @{id='sculta';name='Sculta CLI / MCP';file='sculta.exe';relative='sculta\sculta.exe';version='0.4.7';args=@('--version');match='(?i)sculta\s+(\d+\.\d+\.\d+)';minimum='0.4.7'},
    @{id='powershell';name='PowerShell 7.6.6';file='pwsh.exe';relative='powershell\7.6.6\pwsh.exe';version='7.6.6';args=@('-NoProfile','-NonInteractive','-Command','$PSVersionTable.PSVersion.ToString()');match='(?m)^(\d+\.\d+\.\d+)\s*$';minimum='7.6.6'},
    @{id='python';name='Python 3.11 / pip';file='python.exe';relative='python\3.11\python.exe';version='3.11.9';args=@('-c','import sys; print("%d.%d.%d" % sys.version_info[:3])');match='(?m)^(3\.11\.\d+)\s*$';minimum='3.11.0'},
    @{id='rust';name='Rust / Cargo';file='rustc.exe';relative='rust\toolchain\bin\rustc.exe';version='1.100.1';args=@('--version');match='rustc\s+(\d+\.\d+\.\d+)';minimum='1.85.0'},
    @{id='cuda13';name='CUDA 13.5';file='nvcc.exe';relative='cuda\13.5.1\bin\nvcc.exe';version='13.5.1';args=@('--version');match='release\s+(13\.5)(?:,|\s)';minimum='13.5'},
    @{id='cuda12';name='CUDA 12.8';file='nvcc.exe';relative='cuda\12.8.1\bin\nvcc.exe';version='12.8.1';args=@('--version');match='release\s+(12\.8)(?:,|\s)';minimum='12.8'},
    @{id='msvc';name='MSVC Build Tools (C++)';relative='msvc-buildtools';version='2022';minimum='17.0'},
    @{id='vscommunity';name='Visual Studio Community (C++)';relative='visual-studio-community';version='2022';minimum='17.0'}
  )
}

function Get-BasaltVisualStudios {
  $vswhere=Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
  if(!(Test-Path -LiteralPath $vswhere)){return @()}
  try {
    $json=& $vswhere -all -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -format json -utf8
    if($LASTEXITCODE -ne 0){return @()}
    return @($json | ConvertFrom-Json | Where-Object {$_.isComplete -and $_.isLaunchable})
  } catch {return @()}
}

function Get-BasaltToolInventory {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory=$true)][string]$InstallRoot,
    [hashtable]$Candidates,
    [string[]]$OnlyIds=@(),
    [scriptblock]$Probe={param($program,$arguments) Invoke-BasaltVersionProbe $program $arguments}
  )
  $tools=Join-Path ([IO.Path]::GetFullPath($InstallRoot)) 'tools'
  if(!$OnlyIds.Count -or $OnlyIds -contains 'comfyui') {
    $comfyBase=Join-Path ([IO.Path]::GetFullPath($InstallRoot)) 'engines\comfyui'
    $comfyRoot='';$comfyVersion=''
    try {
      $comfyPointer=Get-Content -LiteralPath (Join-Path $comfyBase 'current.json') -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
      $comfyCandidate=[IO.Path]::GetFullPath([string]$comfyPointer.root)
      if($comfyCandidate.StartsWith(($comfyBase+'\'),[StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath (Join-Path $comfyCandidate 'ComfyUI\main.py')) -and (Test-Path -LiteralPath (Join-Path $comfyCandidate 'python_embeded\python.exe'))) {$comfyRoot=$comfyCandidate;$comfyVersion=[string]$comfyPointer.version}
    } catch { }
    [pscustomobject]@{id='comfyui';name='ComfyUI 画图 / 视频引擎';requestedVersion='';installed=($comfyRoot -ne '');path=$(if($comfyRoot){Join-Path $comfyRoot 'python_embeded\python.exe'}else{''});root=$(if($comfyRoot){$comfyRoot}else{$comfyBase});version=$comfyVersion;status=$(if($comfyRoot){'installed-skip'}else{'not-installed'});selected=$false}
  }

  $records=@{}
  $savedFile=Join-Path $tools 'installed-tools.json'
  if(Test-Path -LiteralPath $savedFile){try{foreach($row in (Get-Content -LiteralPath $savedFile -Raw | ConvertFrom-Json).tools){$records[$row.id]=$row}}catch{}}
  $visualStudios=if($null -eq $Candidates -and (!$OnlyIds.Count -or @($OnlyIds | Where-Object {$_ -in @('msvc','vscommunity')}).Count)){@(Get-BasaltVisualStudios)}else{@()}
  foreach($definition in (Get-BasaltTools | Where-Object {!$OnlyIds.Count -or $_.id -in $OnlyIds})) {
    $id=$definition.id;$found=$null;$paths=@()
    if($null -ne $Candidates) {
      if($Candidates.ContainsKey($id)){$paths=@($Candidates[$id])}
    } elseif($id -in @('msvc','vscommunity')) {
      $paths+=Join-Path $tools $definition.relative
      foreach($vs in $visualStudios) {if($id -eq 'msvc' -or $vs.productId -eq 'Microsoft.VisualStudio.Product.Community'){$paths+=$vs.installationPath}}
      if($records.ContainsKey($id)){$paths+=$records[$id].root}
    } else {
      $paths+=Join-Path $tools $definition.relative
      if($records.ContainsKey($id)){$paths+=$records[$id].path}
      $paths+=@(Get-Command $definition.file -CommandType Application -All -ErrorAction SilentlyContinue | ForEach-Object {$_.Source})
      switch($id) {
        'powershell' { $paths+=Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe' }
        'python' {
          foreach($key in @('HKCU:\Software\Python\PythonCore\3.11\InstallPath','HKLM:\Software\Python\PythonCore\3.11\InstallPath')) {if(Test-Path $key){$directory=(Get-Item $key).GetValue('');if($directory){$paths+=Join-Path $directory 'python.exe'}}}
          $paths+=Join-Path $env:LOCALAPPDATA 'Programs\Python\Python311\python.exe'
        }
        'rust' { $paths+=Join-Path $env:USERPROFILE '.cargo\bin\rustc.exe' }
        'cuda13' {foreach($key in @('CUDA_PATH_V13_5','CUDA_PATH')){$value=[Environment]::GetEnvironmentVariable($key);if($value){$paths+=Join-Path $value 'bin\nvcc.exe'}};$paths+=Join-Path $env:ProgramFiles 'NVIDIA GPU Computing Toolkit\CUDA\v13.5\bin\nvcc.exe'}
        'cuda12' {foreach($key in @('CUDA_PATH_V12_8','CUDA_PATH')){$value=[Environment]::GetEnvironmentVariable($key);if($value){$paths+=Join-Path $value 'bin\nvcc.exe'}};$paths+=Join-Path $env:ProgramFiles 'NVIDIA GPU Computing Toolkit\CUDA\v12.8\bin\nvcc.exe'}
      }
    }
    foreach($candidate in @($paths | Where-Object {$_} | Select-Object -Unique)) {
      if($id -in @('msvc','vscommunity')) {
        $devcmd=Join-Path $candidate 'Common7\Tools\VsDevCmd.bat'
        $compiler=@(Get-ChildItem -Path (Join-Path $candidate 'VC\Tools\MSVC\*\bin\Hostx64\x64\cl.exe') -File -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1)
        if(!(Test-Path -LiteralPath $devcmd) -or !$compiler.Count){continue}
        if($id -eq 'vscommunity' -and !(Test-Path -LiteralPath (Join-Path $candidate 'Common7\IDE\devenv.exe'))){continue}
        $found=@{path=$compiler[0].FullName;root=[IO.Path]::GetFullPath($candidate);version='C++ toolchain';source='existing'};break
      }
      if(!(Test-Path -LiteralPath $candidate -PathType Leaf)){continue}
      $text=& $Probe $candidate $definition.args
      if(!$text){continue}
      $versionMatch=[regex]::Match([string]$text,$definition.match)
      if(!$versionMatch.Success){continue}
      $version=$versionMatch.Groups[1].Value
      if([version]$version -lt [version]$definition.minimum){continue}
      if($id -eq 'rust' -and !(Test-Path -LiteralPath (Join-Path (Split-Path $candidate) 'cargo.exe'))){continue}
      if($id -eq 'python') { $pip=& $Probe $candidate @('-m','pip','--version'); if(!$pip -or $pip -notmatch '(?i)pip\s+\d'){continue} }
      if($null -eq $Candidates -and $id -in @('cuda13','cuda12')) {
        # A failed multipart extraction can leave a runnable nvcc but no runtime.
        # Never treat that partial toolkit as an existing complete installation.
        $cudaRoot=Split-Path (Split-Path $candidate)
        if(!(Test-Path -LiteralPath (Join-Path $cudaRoot 'include\cuda.h')) -or !(Test-Path -LiteralPath (Join-Path $cudaRoot 'lib\x64\cudart.lib'))){continue}
        $cudaComplete=$true
        foreach($runtime in @('cudart64*.dll','cublas64*.dll','nvrtc64*.dll')) {
          $matches=@(Get-ChildItem -Path (Join-Path $cudaRoot ('bin\'+$runtime)),(Join-Path $cudaRoot ('bin\x64\'+$runtime)) -File -ErrorAction SilentlyContinue)
          if(!$matches.Count){$cudaComplete=$false;break}
        }
        if(!$cudaComplete){continue}
      }
      $toolRoot=Split-Path $candidate
      if($id -in @('cuda13','cuda12')){$toolRoot=Split-Path $toolRoot}
      $found=@{path=[IO.Path]::GetFullPath($candidate);root=$toolRoot;version=$version;source='existing'};break
    }
    [pscustomobject]@{
      id=$id;name=$definition.name;requestedVersion=$definition.version;installed=($null -ne $found)
      path=$(if($found){$found.path}else{''});root=$(if($found){$found.root}else{Join-Path $tools $definition.relative})
      version=$(if($found){$found.version}else{''});status=$(if($found){'installed-skip'}else{'not-installed'})
      selected=$false
    }
  }
}

function Save-BasaltToolInventory {
  param([Parameter(Mandatory=$true)][string]$InstallRoot,[Parameter(Mandatory=$true)][object[]]$Tools)
  $directory=Join-Path ([IO.Path]::GetFullPath($InstallRoot)) 'tools'
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  $target=Join-Path $directory 'installed-tools.json'
  $data=@{version=1;updatedAt=[DateTime]::UtcNow.ToString('o');tools=@($Tools | Where-Object {$_.installed})} | ConvertTo-Json -Depth 8
  [IO.File]::WriteAllText($target+'.tmp',$data,[Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath ($target+'.tmp') -Destination $target -Force
}

Export-ModuleMember -Function Get-BasaltTools,Get-BasaltToolInventory,Save-BasaltToolInventory
