param([switch]$RemoveData)
$ErrorActionPreference = "Stop"
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Run from an elevated PowerShell session." }
$serviceName = "psz-community-agent"
$sc = "$env:WINDIR\System32\sc.exe"
& $sc stop $serviceName 2>$null | Out-Null
& $sc delete $serviceName
if ($LASTEXITCODE -ne 0) { throw "Could not delete Agent service; files and data were preserved." }
$serviceRemoved = $false
for ($attempt = 0; $attempt -lt 20; $attempt++) {
  & $sc query $serviceName 2>$null | Out-Null
  if ($LASTEXITCODE -eq 1060) {
    $serviceRemoved = $true
    break
  }
  Start-Sleep -Milliseconds 500
}
if (-not $serviceRemoved) {
  throw "Agent service deletion is still pending; binaries and data were preserved. Retry uninstall after the Service Control Manager releases the service."
}
Remove-Item -LiteralPath (Join-Path $env:ProgramFiles "PlagueStrike\Agent") -Recurse -Force -ErrorAction SilentlyContinue
if ($RemoveData) { Remove-Item -LiteralPath (Join-Path $env:ProgramData "PlagueStrike\Agent") -Recurse -Force }
Write-Output "Agent service and binaries removed. Data preserved unless -RemoveData was supplied."
