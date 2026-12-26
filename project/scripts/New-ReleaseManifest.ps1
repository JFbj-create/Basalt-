param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [string]$OutputDirectory = '',
  [string]$Notes = 'Basalt desktop client update'
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$config = Get-Content -LiteralPath (Join-Path $projectRoot 'desktop\src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
$version = $config.version
$installerPath = (Resolve-Path -LiteralPath $Installer).Path
$signaturePath = $installerPath + '.sig'
if (!(Test-Path -LiteralPath $signaturePath)) { throw 'The installer signature is missing.' }
if (!$OutputDirectory) { $OutputDirectory = Split-Path $installerPath -Parent }
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$signature = (Get-Content -LiteralPath $signaturePath -Raw).Trim()
if (!$signature) { throw 'The installer signature is empty.' }
$name = [IO.Path]::GetFileName($installerPath)
$manifest = [ordered]@{
  version = $version
  notes = $Notes
  pub_date = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
  platforms = [ordered]@{
    'windows-x86_64' = [ordered]@{
      signature = $signature
      url = "https://github.com/JFbj-create/Basalt-/releases/download/v$version/$name"
    }
  }
}
$utf8 = New-Object System.Text.UTF8Encoding $false
[IO.File]::WriteAllText((Join-Path $OutputDirectory 'latest.json'), (($manifest | ConvertTo-Json -Depth 5) + "`n"), $utf8)
Write-Output (Join-Path $OutputDirectory 'latest.json')
