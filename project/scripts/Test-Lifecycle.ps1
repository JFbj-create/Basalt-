param(
  [Parameter(Mandatory=$true)][string]$PayloadDirectory,
  [Parameter(Mandatory=$true)][string]$ResultFile
)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$taskPayload=[IO.Path]::GetFullPath($PayloadDirectory)
if(!$taskPayload.StartsWith('F:\balast\work\',[StringComparison]::OrdinalIgnoreCase)){throw 'Lifecycle tests require an isolated F:\balast\work directory.'}
[void][Reflection.Assembly]::LoadFrom((Join-Path $taskPayload 'tools\lifecycle\BasaltMaintenance.exe'))
$taskCases=New-Object Collections.Generic.List[object]
function Require($Condition,[string]$Message){if(!$Condition){throw $Message}}
function Put([string]$Path,[string]$Content='fixture') { [void][IO.Directory]::CreateDirectory((Split-Path $Path));[IO.File]::WriteAllText($Path,$Content);return $Path }
function Root([string]$Name) {
  $root=Join-Path $taskPayload ('fixtures\'+$Name)
  [void](Put (Join-Path $root 'BasaltLauncher.exe'))
  [void](Put (Join-Path $root 'uninstall.exe'))
  [BasaltLifecycle]::RegisterFiles($root)
  return $root
}
function Check([string]$Name,[scriptblock]$Body) {
  try {& $Body;$taskCases.Add(@{name=$Name;passed=$true});[Console]::WriteLine('PASS '+$Name)}
  catch {$taskCases.Add(@{name=$Name;passed=$false;error=$_.ToString()});throw}
}
function MustReject([scriptblock]$Body) { $rejected=$false;try{& $Body}catch{$rejected=$true};Require $rejected 'Unsafe operation was accepted.' }
$taskPassed=$false
try {
  Check 'Shortcuts resolve to the launcher with spaces and Chinese paths' {
    $root=Root "安装 目录' & 空格"
    $desktop=Join-Path $taskPayload 'fake-desktop'
    $menu=Join-Path $taskPayload 'fake-start-menu'
    [BasaltLifecycle]::SetShortcut($root,$desktop,$true)
    [BasaltLifecycle]::SetShortcut($root,$menu,$true)
    foreach($folder in @($desktop,$menu)){Require ([BasaltLifecycle]::Same([BasaltLifecycle]::ShortcutTarget((Join-Path $folder 'Basalt.lnk')),(Join-Path $root 'BasaltLauncher.exe'))) 'Wrong shortcut target.'}
    $shell=New-Object -ComObject WScript.Shell
    $link=$shell.CreateShortcut((Join-Path $desktop 'Basalt.lnk'))
    try {Require ([BasaltLifecycle]::Same($link.WorkingDirectory,$root)) 'Wrong shortcut working directory.';Require ($link.IconLocation -eq ((Join-Path $root 'BasaltLauncher.exe')+',0')) 'Shortcut does not use the application icon.'}
    finally {[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($link);[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)}
    [BasaltLifecycle]::SetShortcut($root,$desktop,$false)
    Require (!(Test-Path -LiteralPath (Join-Path $desktop 'Basalt.lnk'))) 'Unchecked desktop option left an owned shortcut.'
  }
  Check 'Disabling shortcuts preserves another installation shortcut' {
    $root=Root 'app-one';$other=Root 'app-two';$desktop=Join-Path $taskPayload 'foreign-desktop'
    [BasaltLifecycle]::SetShortcut($other,$desktop,$true)
    [BasaltLifecycle]::SetShortcut($root,$desktop,$false)
    Require ([BasaltLifecycle]::Same([BasaltLifecycle]::ShortcutTarget((Join-Path $desktop 'Basalt.lnk')),(Join-Path $other 'BasaltLauncher.exe'))) 'Another installation shortcut was removed.'
  }
  Check 'Full cleanup removes installed engines tools chats settings and caches' {
    $root=Root 'full-clean'
    foreach($file in @('engines\optional\engine.exe','tools\private\python.exe','host\cache\bytecode.pyc','work\generated.txt')){[void](Put (Join-Path $root $file))}
    $lockedAttribute=Join-Path $root 'engines\optional\engine.exe';[IO.File]::SetAttributes($lockedAttribute,[IO.FileAttributes]::ReadOnly)
    $profiles=@((Join-Path $taskPayload 'full-profile\Roaming\BasaltLauncher'),(Join-Path $taskPayload 'full-profile\Local\BasaltLauncher'))
    foreach($profile in $profiles){[void](Put (Join-Path $profile 'strata\chats\conversation.json'));[void](Put (Join-Path $profile 'cache\kv.bin'));[void](Put (Join-Path $profile 'settings.json'))}
    $external=Put (Join-Path $taskPayload 'external-models\keep.gguf')
    $desktop=Join-Path $taskPayload 'full-desktop';[BasaltLifecycle]::SetShortcut($root,$desktop,$true)
    [BasaltLifecycle]::CleanFiles($root,[string[]]$profiles,[string[]]@($desktop),$false)
    foreach($profile in $profiles){Require (!(Test-Path -LiteralPath $profile)) 'Personal data was retained during a full uninstall.'}
    Require (!(Test-Path -LiteralPath (Join-Path $root 'engines'))) 'Optional engines remained.'
    Require (!(Test-Path -LiteralPath (Join-Path $root 'tools'))) 'Private tools remained.'
    Require (!(Test-Path -LiteralPath (Join-Path $desktop 'Basalt.lnk'))) 'Owned shortcut remained.'
    Require (Test-Path -LiteralPath $external) 'External model library was removed.'
    Require ((Get-ChildItem -LiteralPath $root -Force).Count -eq 2) 'Only the in-place uninstaller and ownership marker should remain for the caller.'
  }
  Check 'Upgrade cleanup preserves profile data while replacing installed files' {
    $root=Root 'upgrade-clean';$profile=Join-Path $taskPayload 'upgrade-profile\BasaltLauncher';$chat=Put (Join-Path $profile 'strata\chats\keep.json')
    [BasaltLifecycle]::CleanFiles($root,[string[]]@($profile),[string[]]@(),$true)
    Require (Test-Path -LiteralPath $chat) 'Upgrade deleted conversation data.'
    Require (!(Test-Path -LiteralPath (Join-Path $root 'BasaltLauncher.exe'))) 'Upgrade retained the old launcher.'
  }
  Check 'Missing ownership marker refuses deletion before touching profiles' {
    $root=Root 'missing-marker';Remove-Item -LiteralPath (Join-Path $root '.basalt-install.json')
    $profile=Join-Path $taskPayload 'marker-profile\BasaltLauncher';$chat=Put (Join-Path $profile 'chat.json')
    MustReject {[BasaltLifecycle]::CleanFiles($root,[string[]]@($profile),[string[]]@(),$false)}
    Require (Test-Path -LiteralPath $chat) 'Profile was deleted before root validation.'
    Require (Test-Path -LiteralPath (Join-Path $root 'BasaltLauncher.exe')) 'Unmarked directory was modified.'
  }
  Check 'Mismatched ownership marker cannot delete another installation' {
    $root=Root 'mismatched-marker';$other=Root 'marker-other';Copy-Item -LiteralPath (Join-Path $other '.basalt-install.json') -Destination (Join-Path $root '.basalt-install.json') -Force
    MustReject {[BasaltLifecycle]::CleanFiles($root,[string[]]@(),[string[]]@(),$false)}
    Require (Test-Path -LiteralPath (Join-Path $root 'BasaltLauncher.exe')) 'Mismatched directory was modified.'
  }
  Check 'All profile destinations are validated before the first deletion' {
    $root=Root 'profile-preflight';$profile=Join-Path $taskPayload 'preflight\BasaltLauncher';$chat=Put (Join-Path $profile 'chat.json')
    MustReject {[BasaltLifecycle]::CleanFiles($root,[string[]]@($profile,(Join-Path $taskPayload 'not-basalt')),[string[]]@(),$false)}
    Require (Test-Path -LiteralPath $chat) 'Valid profile was removed before an invalid destination was rejected.'
  }
  Check 'Directory junction cleanup preserves the external target' {
    $root=Root 'junction-clean';$outside=Join-Path $taskPayload 'junction-outside';$sentinel=Put (Join-Path $outside 'keep.txt')
    $junction=Join-Path $root 'linked-models';New-Item -ItemType Junction -Path $junction -Target $outside | Out-Null
    [BasaltLifecycle]::CleanFiles($root,[string[]]@(),[string[]]@(),$false)
    Require (Test-Path -LiteralPath $sentinel) 'Junction target contents were deleted.'
    Require (!(Test-Path -LiteralPath $junction)) 'Directory junction remained.'
  }
  Check 'Installation through a junction and broad filesystem roots are rejected' {
    MustReject {[void][BasaltLifecycle]::CheckInstallRoot('F:\')}
    MustReject {[void][BasaltLifecycle]::CheckInstallRoot([Environment]::GetFolderPath('UserProfile'))}
    $outside=Join-Path $taskPayload 'path-outside';[void][IO.Directory]::CreateDirectory($outside)
    $junction=Join-Path $taskPayload 'install-junction';New-Item -ItemType Junction -Path $junction -Target $outside | Out-Null
    MustReject {[void][BasaltLifecycle]::CheckInstallRoot((Join-Path $junction 'app'))}
  }
  Check 'Release workspace cannot become a recursively removed install root' {
    $workspace=Join-Path $taskPayload 'release-workspace';[void](Put (Join-Path $workspace 'work\project\AGENTS.md'));[void](Put (Join-Path $workspace 'work\project\host\package.json'))
    MustReject {[void][BasaltLifecycle]::CheckInstallRoot($workspace)}
  }
  Check 'Deep cache paths are removed without leaving Python or browser caches' {
    $root=Root 'long-cache';$deep=Join-Path $root 'cache'
    Add-Type -TypeDefinition 'public static class LongCacheFixture { [System.Runtime.InteropServices.DllImport("kernel32.dll",CharSet=System.Runtime.InteropServices.CharSet.Unicode,SetLastError=true)] public static extern bool CreateDirectoryW(string name,System.IntPtr security); [System.Runtime.InteropServices.DllImport("kernel32.dll",CharSet=System.Runtime.InteropServices.CharSet.Unicode,SetLastError=true)] public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string name,uint access,uint sharing,System.IntPtr security,uint creation,uint attributes,System.IntPtr template); }'
    Require ([LongCacheFixture]::CreateDirectoryW(('\\?\'+$deep),[IntPtr]::Zero)) 'Could not create the fixture cache directory.'
    foreach($index in 1..12){$deep+='\nested-cache-directory-'+$index;Require ([LongCacheFixture]::CreateDirectoryW(('\\?\'+$deep),[IntPtr]::Zero)) 'Could not create the deep cache fixture.'}
    $handle=[LongCacheFixture]::CreateFileW(('\\?\'+$deep+'\cached.dat'),0x40000000,0,[IntPtr]::Zero,2,128,[IntPtr]::Zero)
    try{Require (!$handle.IsInvalid) 'Could not create the deep cache fixture file.'}finally{$handle.Dispose()}
    $processInfo=New-Object Diagnostics.ProcessStartInfo
    $processInfo.FileName=Join-Path $taskPayload 'tools\lifecycle\BasaltMaintenance.exe';$processInfo.Arguments='--remove --root "'+$root+'" --keep-data';$processInfo.UseShellExecute=$false;$processInfo.CreateNoWindow=$true
    $process=[Diagnostics.Process]::Start($processInfo)
    try{Require ($process.WaitForExit(45000)) 'Deep cache cleanup timed out.';Require ($process.ExitCode -eq 0) 'Maintenance worker could not delete a deep cache.'}finally{if(!$process.HasExited){$process.Kill()};$process.Dispose()}
    Require (!(Test-Path -LiteralPath (Join-Path $root 'cache'))) 'Deep cache path was retained.'
  }
  Check 'Uninstall closes owned external children and preserves unrelated processes' {
    $root=Root 'process-scope';$probe=Join-Path $taskPayload 'scope-probe.exe';$ownedProbe=Join-Path $root 'scope-probe.exe'
    Add-Type -TypeDefinition 'public static class ScopeProbe { public static int Main(string[] args) { if(args[0]=="--spawn") { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(args[1],"--stay \""+args[2]+"\""){UseShellExecute=false,CreateNoWindow=true}); } else {System.IO.File.WriteAllText(args[1],System.Diagnostics.Process.GetCurrentProcess().Id.ToString());} System.Threading.Thread.Sleep(120000);return 0; } }' -OutputAssembly $probe -OutputType ConsoleApplication
    Copy-Item -LiteralPath $probe -Destination $ownedProbe
    $childPidFile=Join-Path $taskPayload 'owned-child-pid.txt';$controlPidFile=Join-Path $taskPayload 'control-pid.txt'
    $start=New-Object Diagnostics.ProcessStartInfo
    $start.FileName=$ownedProbe;$start.Arguments='--spawn "'+$probe+'" "'+$childPidFile+'"';$start.UseShellExecute=$false;$start.CreateNoWindow=$true
    $parent=[Diagnostics.Process]::Start($start);$child=$null;$control=$null
    try {
      $start.FileName=$probe;$start.Arguments='--stay "'+$controlPidFile+'"';$control=[Diagnostics.Process]::Start($start)
      $clock=[Diagnostics.Stopwatch]::StartNew()
      while((!(Test-Path -LiteralPath $childPidFile) -or !(Test-Path -LiteralPath $controlPidFile)) -and $clock.ElapsedMilliseconds -lt 10000){Start-Sleep -Milliseconds 50}
      $child=[Diagnostics.Process]::GetProcessById([int][IO.File]::ReadAllText($childPidFile))
      [BasaltLifecycle]::StopOwnProcesses($root)
      Require ($parent.WaitForExit(5000) -and $child.WaitForExit(5000)) 'Owned process tree was retained.'
      Require (!$control.HasExited) 'An unrelated process using the same executable was stopped.'
    } finally {foreach($process in @($parent,$child,$control)){if($null -ne $process){if(!$process.HasExited){$process.Kill();[void]$process.WaitForExit(5000)};$process.Dispose()}}}
  }
  Check 'Real standalone NSIS uninstall removes its original executable and folder' {
    $root=Root 'standalone-uninstall';Copy-Item -LiteralPath (Join-Path $taskPayload 'uninstall.exe') -Destination (Join-Path $root 'uninstall.exe') -Force
    $process=Start-Process -FilePath (Join-Path $root 'uninstall.exe') -ArgumentList '/S /KEEPDATA' -WindowStyle Hidden -PassThru
    try {
      Require ($process.WaitForExit(45000)) 'Standalone uninstall launcher did not exit.'
      $clock=[Diagnostics.Stopwatch]::StartNew()
      while((Test-Path -LiteralPath $root) -and $clock.ElapsedMilliseconds -lt 45000){Start-Sleep -Milliseconds 100}
      Require (!(Test-Path -LiteralPath $root)) 'Standalone uninstall left its original executable or directory.'
    } finally {if(!$process.HasExited){$process.Kill()};$process.Dispose()}
  }
  Check 'Real NSIS upgrade uninstall waits in place and clears its owned files' {
    $root=Root '真实 卸载入口';Copy-Item -LiteralPath (Join-Path $taskPayload 'uninstall.exe') -Destination (Join-Path $root 'uninstall.exe') -Force
    [void](Put (Join-Path $root 'engines\optional\engine.exe'))
    $processInfo=New-Object Diagnostics.ProcessStartInfo
    $processInfo.FileName=Join-Path $root 'uninstall.exe';$processInfo.Arguments='/S /KEEPDATA _?='+$root;$processInfo.UseShellExecute=$false;$processInfo.CreateNoWindow=$true
    $process=[Diagnostics.Process]::Start($processInfo)
    try{Require ($process.WaitForExit(45000)) 'Uninstall did not finish within its test deadline.';Require ($process.ExitCode -eq 0) 'Real uninstaller returned failure.'}finally{if(!$process.HasExited){$process.Kill()};$process.Dispose()}
    Require (!(Test-Path -LiteralPath (Join-Path $root 'BasaltLauncher.exe'))) 'Uninstaller returned before removing the launcher.'
    Require (!(Test-Path -LiteralPath (Join-Path $root 'engines'))) 'Uninstaller left optional engines.'
    Require (!(Test-Path -LiteralPath (Join-Path $root '.basalt-install.json'))) 'Uninstaller did not finish its cleanup transaction.'
    Remove-Item -LiteralPath (Join-Path $root 'uninstall.exe') -Force
    Remove-Item -LiteralPath $root
  }
  $taskPassed=$true
}catch{[Console]::Error.WriteLine(($_|Out-String))}
finally {
  $report=@{passed=$taskPassed;tests=@($taskCases.ToArray());liveProfilesDeleted=$false;liveInstallationChanged=$false;realNsisUninstallerTested=$true;profileCleanupTestedOnlyInFixtures=$true}
  [IO.File]::WriteAllText($ResultFile,($report|ConvertTo-Json -Depth 10),[Text.UTF8Encoding]::new($false))
}
if(!$taskPassed){exit 1}
