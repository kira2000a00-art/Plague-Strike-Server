param([switch]$RemoveData)
$ErrorActionPreference = "Stop"
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Run from an elevated PowerShell session." }
$serviceName = "psz-community-agent"
$serverServiceName = "PlagueStrikeDedicatedServer"
$sc = "$env:WINDIR\System32\sc.exe"
$agentService = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
$serviceRemoved = $false

if ($null -ne $agentService) {
  if ($agentService.Status -eq [System.ServiceProcess.ServiceControllerStatus]::StartPending) {
    $agentService.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Running,[TimeSpan]::FromSeconds(60))
    $agentService.Refresh()
  }
  if ($agentService.Status -ne [System.ServiceProcess.ServiceControllerStatus]::Stopped) {
    & $sc stop $serviceName 2>$null | Out-Null
    $agentService.Refresh()
    if ($agentService.Status -ne [System.ServiceProcess.ServiceControllerStatus]::Stopped) {
      $agentService.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped,[TimeSpan]::FromSeconds(60))
    }
  }
  $agentService.Refresh()
  if ($agentService.Status -ne [System.ServiceProcess.ServiceControllerStatus]::Stopped) {
    throw "Agent service did not stop; files, data, and service DACL were preserved."
  }

  if (Get-Service -Name $serverServiceName -ErrorAction SilentlyContinue) {
    $daclHelperPath = Join-Path $PSScriptRoot "grant-dedicated-server-access.ps1"
    if (-not (Test-Path -LiteralPath $daclHelperPath -PathType Leaf)) {
      throw "DACL helper is missing; refusing to delete Agent service while its Dedicated Server service ACE may remain."
    }
    & $daclHelperPath -Revoke -Apply
    if ($LASTEXITCODE -ne 0) {
      throw "Could not verify removal of Agent lifecycle rights from the Dedicated Server service DACL; Agent service and files were preserved."
    }
  }

  & $sc delete $serviceName
  if ($LASTEXITCODE -ne 0) { throw "Could not delete Agent service; files and data were preserved." }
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
} else {
  $serviceRemoved = $true
  if (Get-Service -Name $serverServiceName -ErrorAction SilentlyContinue) {
    Write-Warning "Agent service is already absent; inspect the Dedicated Server DACL manually for an orphaned NT SERVICE\psz-community-agent ACE."
  }
}

if ($serviceRemoved) {
  $installDir = Join-Path $env:ProgramFiles "PlagueStrike\Agent"
  if (Test-Path -LiteralPath $installDir) {
    Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction Stop
    if (Test-Path -LiteralPath $installDir) { throw "Agent binary directory still exists after uninstall." }
  }
  if ($RemoveData) {
    $dataDir = Join-Path $env:ProgramData "PlagueStrike\Agent"
    if (Test-Path -LiteralPath $dataDir) {
      Remove-Item -LiteralPath $dataDir -Recurse -Force -ErrorAction Stop
      if (Test-Path -LiteralPath $dataDir) { throw "Agent data directory still exists after removal." }
    }
  }
}
Write-Output "Agent service and binaries removed. Dedicated Server service lifecycle rights were revoked when the Agent service was present. Data preserved unless -RemoveData was supplied."
