param([switch]$RemoveData)
$ErrorActionPreference = "Stop"
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Run from an elevated PowerShell session." }
$sc = "$env:WINDIR\\System32\\sc.exe"
& $sc stop "psz-community-agent" 2>$null
& $sc delete "psz-community-agent"
if ($LASTEXITCODE -ne 0) { throw "Could not delete Agent service." }
Remove-Item -LiteralPath (Join-Path $env:ProgramFiles "PlagueStrike\\Agent") -Recurse -Force -ErrorAction SilentlyContinue
if ($RemoveData) { Remove-Item -LiteralPath (Join-Path $env:ProgramData "PlagueStrike\\Agent") -Recurse -Force }
Write-Output "Agent service and binaries removed. Data preserved unless -RemoveData was supplied."
