param(
  [Parameter(Mandatory=$true)][string]$ResourceDirectory,
  [Parameter(Mandatory=$true)][string]$StubFile,
  [Parameter(Mandatory=$true)][string]$ResultFile
)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$taskResults=New-Object 'System.Collections.Generic.List[object]'
function Check([string]$Name,[scriptblock]$Body) {
  try { & $Body; $taskResults.Add(@{name=$Name;passed=$true});[Console]::WriteLine('PASS '+$Name) }
  catch {$taskResults.Add(@{name=$Name;passed=$false;error=$_.ToString()});throw}
}
function Require([bool]$Condition,[string]$Message) {if(!$Condition){throw $Message}}
function Invoke-Script([string]$Name,[string[]]$Extra=@()) {
  $taskArguments=New-Object 'System.Collections.Generic.List[string]'
  $taskArguments.AddRange([string[]][CompactInstaller]::ScriptArgs($Name,$script:taskInstallRoot))
  $taskArguments.AddRange($Extra)
  return [CompactInstaller]::Run('powershell.exe',$taskArguments,$null,120000,[NullString]::Value).GetAwaiter().GetResult()
}
function Write-Utf8([string]$Path,[string]$Value) {[IO.File]::WriteAllText($Path,$Value,[Text.UTF8Encoding]::new($true))}
function Fixture-Hash([string]$Path) {
  $taskStream=[IO.File]::OpenRead($Path);$taskHasher=[Security.Cryptography.SHA256]::Create()
  try {return [BitConverter]::ToString($taskHasher.ComputeHash($taskStream)).Replace('-','').ToLowerInvariant()}
  finally {$taskHasher.Dispose();$taskStream.Dispose()}
}
$taskPassed=$false
try {
  Check 'Actual Windows PowerShell 5.1' {Require ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1) 'Must test the real Windows PowerShell 5.1 interpreter.'}
  foreach($taskName in @('ToolInventory.psm1','Get-ToolInventory.ps1','Install-SelectedComponents.ps1')) {
    Check ('Packaged BOM and file parsing: '+$taskName) {
      $taskPath=Join-Path $ResourceDirectory $taskName
      $taskBytes=[IO.File]::ReadAllBytes($taskPath)
      Require ($taskBytes.Length -gt 3 -and [BitConverter]::ToString($taskBytes[0..2]) -eq 'EF-BB-BF') 'Missing UTF-8 BOM.'
      $taskTokens=$null;$taskErrors=$null
      [void][Management.Automation.Language.Parser]::ParseFile($taskPath,[ref]$taskTokens,[ref]$taskErrors)
      Require ($taskErrors.Count -eq 0) (($taskErrors | Out-String))
    }
  }
  [void][Reflection.Assembly]::LoadFrom($StubFile)
  [CompactInstaller]::Resources=$ResourceDirectory
  [CompactInstaller]::Log=Join-Path $ResourceDirectory 'launcher.log'
  $script:taskInstallRoot=Join-Path $ResourceDirectory '安装 目录'' & $(不应执行)'
  $taskProgressFile=Join-Path $ResourceDirectory '中文 安装进度.jsonl'
  Check 'Desktop, installer and packaged manifest versions match' {
    $taskVersion=(Get-Content -LiteralPath (Join-Path $ResourceDirectory 'compact-components.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
    Require (@($taskVersion,($taskVersion+'.0')) -contains [Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $ResourceDirectory 'release-launcher.exe')).FileVersion) 'Desktop release version mismatch.'
    Require ([Diagnostics.FileVersionInfo]::GetVersionInfo($StubFile).FileVersion -eq ($taskVersion+'.0')) 'Installer release version mismatch.'
  }
  Check 'PlanOnly with empty selection and special Chinese path' {
    $taskPlan=Invoke-Script 'Install-SelectedComponents.ps1' @('-Selected','','-PlanOnly') | ConvertFrom-Json
    Require ($taskPlan.root -eq $taskInstallRoot) 'Installation path was changed by argument quoting.'
    Require (@($taskPlan.plan).Count -eq 0 -and !$taskPlan.networkRequired) 'An empty selection must not install or download.'
    Require (!(Test-Path -LiteralPath $taskInstallRoot)) 'PlanOnly mutated the application directory.'
  }
  Check 'Inventory imports packaged module and preserves Chinese names' {
    $taskInventory=@(Invoke-Script 'Get-ToolInventory.ps1' | ConvertFrom-Json)
    Require (@($taskInventory | Where-Object {$_.id -eq 'comfyui' -and $_.name -match '画图'}).Count -gt 0) 'Chinese module text was corrupted.'
  }
  Check 'Early parser diagnostics use UTF-8 before script execution' {
    Write-Utf8 (Join-Path $ResourceDirectory 'broken.ps1') "param([string]`$InstallRoot)`r`nthrow '中文解析错误"
    $taskFailure=''
    try {[void](Invoke-Script 'broken.ps1')} catch {$taskFailure=$_.ToString()}
    Require ($taskFailure.Contains('中文解析错误') -and !$taskFailure.Contains([char]0xfffd)) 'Parser diagnostics were lost or decoded incorrectly.'
  }
  Check 'Early runtime errors keep Chinese text and a failure exit code' {
    Write-Utf8 (Join-Path $ResourceDirectory 'failure.ps1') "param([string]`$InstallRoot)`r`nthrow '中文运行错误'"
    $taskFailure=''
    try {[void](Invoke-Script 'failure.ps1')} catch {$taskFailure=$_.ToString()}
    Require ($taskFailure.Contains('中文运行错误') -and !$taskFailure.Contains([char]0xfffd)) 'Runtime diagnostics were lost or decoded incorrectly.'
  }
  # Replace only this isolated fixture's manifest with a tiny synthetic engine.
  # The packaged installer script/module/DLL and launcher remain unchanged.
  $taskPayload=Join-Path $ResourceDirectory 'fixture-payload'
  [void][IO.Directory]::CreateDirectory($taskPayload)
  $taskProgram=Join-Path $taskPayload 'server.exe'
  Add-Type -TypeDefinition 'public static class FixtureEngine { public static int Main(string[] args) { System.Console.WriteLine("fixture-engine 1.0"); return 0; } }' -OutputAssembly $taskProgram -OutputType ConsoleApplication
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $taskArchive=Join-Path $ResourceDirectory 'fixture-engine.zip'
  [IO.Compression.ZipFile]::CreateFromDirectory($taskPayload,$taskArchive)
  $taskManifest=@{version='0.2.46';coreHostRemovals=@('host/dist/obsolete.txt');components=@(@{id='powerinfer';name='中文测试引擎';kind='zip';engine=$true;bundled=$true;defaultSelected=$false;target='engines/powerinfer';downloadBytes=0;assets=@(@{name='fixture-engine.zip';embedded='fixture-engine.zip';size=(Get-Item -LiteralPath $taskArchive).Length;sha256=(Fixture-Hash $taskArchive)})})}
  $taskRootPayload=Join-Path $ResourceDirectory 'fixture-root'
  [void][IO.Directory]::CreateDirectory($taskRootPayload)
  Write-Utf8 (Join-Path $taskRootPayload 'release-marker.txt') '新的桌面版本覆盖已应用'
  $taskRootArchive=Join-Path $ResourceDirectory 'fixture-root.zip'
  [IO.Compression.ZipFile]::CreateFromDirectory($taskRootPayload,$taskRootArchive)
  $taskManifest.requiredAssets=@(@{id='desktop-release-fix';target='.';requires='BasaltLauncher.exe';name='fixture-root.zip';embedded='fixture-root.zip';size=(Get-Item -LiteralPath $taskRootArchive).Length;sha256=(Fixture-Hash $taskRootArchive)})
  Write-Utf8 (Join-Path $ResourceDirectory 'compact-components.json') ($taskManifest | ConvertTo-Json -Depth 12)
  $taskOldHost=Join-Path $taskInstallRoot 'host/dist'
  [void][IO.Directory]::CreateDirectory($taskOldHost)
  Write-Utf8 (Join-Path $taskOldHost 'obsolete.txt') 'obsolete fixture asset'
  Write-Utf8 (Join-Path $taskOldHost 'keep.txt') 'preserve fixture asset'
  Write-Utf8 (Join-Path $taskInstallRoot 'BasaltLauncher.exe') 'core launcher fixture trigger'
  Check 'Selected component plan stays offline and does not write progress' {
    $taskPlan=Invoke-Script 'Install-SelectedComponents.ps1' @('-Selected','powerinfer','-PlanOnly','-ProgressFile',$taskProgressFile) | ConvertFrom-Json
    Require (@($taskPlan.plan).Count -eq 1 -and $taskPlan.plan[0].action -eq 'extract-bundled' -and !$taskPlan.networkRequired) 'Incorrect offline component plan.'
    Require (!(Test-Path -LiteralPath $taskProgressFile)) 'PlanOnly wrote installation progress.'
  }
  Check 'Real isolated extraction, engine probe, progress and successful report' {
    $taskOutput=Invoke-Script 'Install-SelectedComponents.ps1' @('-Selected','powerinfer','-ProgressFile',$taskProgressFile)
    $taskEvents=@($taskOutput -split "`r?`n" | Where-Object {$_} | ForEach-Object {$_ | ConvertFrom-Json})
    $taskFileEvents=@(Get-Content -LiteralPath $taskProgressFile -Encoding UTF8 | ForEach-Object {$_ | ConvertFrom-Json})
    Require ($taskEvents[-1].state -eq 'complete' -and $taskFileEvents[-1].state -eq 'complete') 'Completion event missing.'
    Require (@($taskEvents | Where-Object {$_.state -eq 'extract' -and $_.path.Contains('安装 目录')}).Count -gt 0) 'Live extraction progress/path missing.'
    $taskReport=Get-Content -LiteralPath (Join-Path $taskInstallRoot 'tools/installation-report.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Require ($taskReport.success -and $taskReport.components[0].status -eq 'installed') 'Successful installation was not recorded.'
    Require (Test-Path -LiteralPath (Join-Path $taskInstallRoot 'engines/powerinfer/server.exe')) 'Synthetic engine was not extracted.'
    Require (!(Test-Path -LiteralPath (Join-Path $taskOldHost 'obsolete.txt'))) 'Frozen obsolete host entry was not removed.'
    Require (Test-Path -LiteralPath (Join-Path $taskOldHost 'keep.txt')) 'Unlisted host file was removed.'
    Require (([IO.File]::ReadAllText((Join-Path $taskInstallRoot 'release-marker.txt'),[Text.Encoding]::UTF8)) -eq '新的桌面版本覆盖已应用') 'Required root desktop overlay was not applied.'
  }
  Check 'Repeat execution detects an existing component and safely skips it' {
    $taskPlan=Invoke-Script 'Install-SelectedComponents.ps1' @('-Selected','powerinfer','-PlanOnly') | ConvertFrom-Json
    Require ($taskPlan.plan[0].action -eq 'skip-existing') 'Existing runnable component not detected.'
    [void](Invoke-Script 'Install-SelectedComponents.ps1' @('-Selected','powerinfer','-ProgressFile',$taskProgressFile))
    $taskReport=Get-Content -LiteralPath (Join-Path $taskInstallRoot 'tools/installation-report.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Require ($taskReport.success -and $taskReport.components[0].status -eq 'skipped-existing') 'Repeat install was not skipped.'
  }
  # Exercise the real packaged wrapper with a tiny native child which emits
  # the same JSON error protocol as the optional-engine installer.
  $taskFixtureNode=Join-Path $taskInstallRoot 'node/node.exe'
  [void][IO.Directory]::CreateDirectory((Split-Path $taskFixtureNode))
  [void][IO.Directory]::CreateDirectory((Join-Path $taskInstallRoot 'host/server'))
  Write-Utf8 (Join-Path $taskInstallRoot 'host/server/install-optional-engine.mjs') '// Isolated native fixture handles the installer protocol.'
  Add-Type -TypeDefinition 'public static class FailingEngineInstaller { public static int Main(string[] args) { System.Console.OutputEncoding = new System.Text.UTF8Encoding(false); if (System.Array.IndexOf(args,"qengine") >= 0) { System.Console.Error.WriteLine("依赖下载失败：原始错误"); return 19; } System.Console.Error.WriteLine("native diagnostic"); System.Console.WriteLine("{\"state\":\"error\",\"message\":\"Git 组件校验失败：中文详情\",\"percent\":0}"); return 17; } }' -OutputAssembly $taskFixtureNode -OutputType ConsoleApplication
  $taskManifest.components=@(@{id='polystrata';name='PolyStrata';kind='engine-online';engine=$true;bundled=$false;defaultSelected=$false;target='engines/polystrata';assets=@()},@{id='qengine';name='QEngine';kind='engine-online';engine=$true;bundled=$false;defaultSelected=$false;target='engines/qengine';assets=@()})
  Write-Utf8 (Join-Path $ResourceDirectory 'compact-components.json') ($taskManifest | ConvertTo-Json -Depth 12)
  Check 'Online engine errors survive native stderr and reach the final component report' {
    $taskFailure=''
    try {[void](Invoke-Script 'Install-SelectedComponents.ps1' @('-Selected','polystrata','-ProgressFile',$taskProgressFile))} catch {$taskFailure=$_.ToString()}
    Require ($taskFailure.Length -gt 0) 'Failed child installer was reported as successful.'
    $taskReport=Get-Content -LiteralPath (Join-Path $taskInstallRoot 'tools/installation-report.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $taskComponent=@($taskReport.components | Where-Object {$_.id -eq 'polystrata'})
    Require (!$taskReport.success -and $taskComponent.Count -eq 1 -and $taskComponent[0].status -eq 'failed') 'Failed component was not recorded.'
    Require ($taskComponent[0].error.Contains('Git 组件校验失败：中文详情')) ('Child JSON error was lost: '+$taskComponent[0].error)
    $taskErrors=@(Get-Content -LiteralPath $taskProgressFile -Encoding UTF8 | ForEach-Object {$_ | ConvertFrom-Json} | Where-Object {$_.state -eq 'component-error'})
    Require (@($taskErrors | Where-Object {$_.message.Contains('Git 组件校验失败：中文详情')}).Count -gt 0) 'Detailed component progress error was lost.'
  }
  Check 'Online engine failure without JSON preserves UTF-8 native diagnostics' {
    $taskFailure=''
    try {[void](Invoke-Script 'Install-SelectedComponents.ps1' @('-Selected','qengine'))} catch {$taskFailure=$_.ToString()}
    Require ($taskFailure.Length -gt 0) 'Native child failure was swallowed.'
    $taskReport=Get-Content -LiteralPath (Join-Path $taskInstallRoot 'tools/installation-report.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Require (!$taskReport.success -and $taskReport.components[0].error.Contains('依赖下载失败：原始错误')) ('Native stderr was lost: '+$taskReport.components[0].error)
    $taskDiagnostic=Get-Content -LiteralPath (Join-Path $taskInstallRoot 'tools/.setup/qengine-install.stderr.log') -Raw -Encoding UTF8
    Require ($taskDiagnostic.Contains('依赖下载失败：原始错误')) 'UTF-8 diagnostic file was corrupted.'
  }
  $taskPassed=$true
} catch {[Console]::Error.WriteLine(($_ | Out-String))}
finally {
  $taskReport=@{passed=$taskPassed;powershell=$PSVersionTable.PSVersion.ToString();tests=@($taskResults.ToArray());fixtureDirectory=$ResourceDirectory;liveInstallationChanged=$false;realCoreInstallationTested=$false;uacPromptTested=$false}
  [IO.File]::WriteAllText($ResultFile,($taskReport | ConvertTo-Json -Depth 12),[Text.UTF8Encoding]::new($false))
}
if(!$taskPassed){exit 1}
