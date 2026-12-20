param(
  [Parameter(Mandatory=$true)][string]$ConfigPath,
  [string]$BinaryPath = (Join-Path $PSScriptRoot "..\psz-community-agent.exe")
)
$ErrorActionPreference = "Stop"
$serviceName = "psz-community-agent"
$serverServiceName = "PlagueStrikeDedicatedServer"
$installDir = Join-Path $env:ProgramFiles "PlagueStrike\Agent"
$dataDir = Join-Path $env:ProgramData "PlagueStrike\Agent"
$stateDir = Join-Path $dataDir "State"
$configDest = Join-Path $dataDir "config.json"
$sc = "$env:WINDIR\System32\sc.exe"

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Run installer from an elevated PowerShell session." }
if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) { throw "Config file not found." }
if (-not (Test-Path -LiteralPath $BinaryPath -PathType Leaf)) { throw "Agent binary not found; build psz-community-agent.exe first." }
if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) { throw "Agent service already exists; refusing to overwrite." }
if (-not (Get-Service -Name $serverServiceName -ErrorAction SilentlyContinue)) { throw "Required Dedicated Server service '$serverServiceName' does not exist." }
if (Test-Path -LiteralPath $installDir) { throw "Agent install directory already exists; refusing to overwrite." }
if (Test-Path -LiteralPath $dataDir) { throw "Agent data directory already exists; refusing to overwrite existing data." }

$installCreated = $false
$dataCreated = $false
$stateCreated = $false
$serviceCreated = $false
try {
  New-Item -ItemType Directory -Path $installDir | Out-Null
  $installCreated = $true
  New-Item -ItemType Directory -Path $dataDir | Out-Null
  $dataCreated = $true
  New-Item -ItemType Directory -Path $stateDir | Out-Null
  $stateCreated = $true

  # Lock down files before registering the service. The dedicated service SID
  # is added only after SCM has created the service object.
  $dataAcl = New-Object System.Security.AccessControl.DirectorySecurity
  $dataAcl.SetAccessRuleProtection($true,$false)
  foreach ($identity in @("SYSTEM","BUILTIN\Administrators")) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"FullControl","ContainerInherit,ObjectInherit","None","Allow")
    $dataAcl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $dataDir -AclObject $dataAcl

  $stateAcl = New-Object System.Security.AccessControl.DirectorySecurity
  $stateAcl.SetAccessRuleProtection($true,$false)
  foreach ($identity in @("SYSTEM","BUILTIN\Administrators")) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"FullControl","ContainerInherit,ObjectInherit","None","Allow")
    $stateAcl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $stateDir -AclObject $stateAcl

  $installAcl = New-Object System.Security.AccessControl.DirectorySecurity
  $installAcl.SetAccessRuleProtection($true,$false)
  foreach ($identity in @("SYSTEM","BUILTIN\Administrators")) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"FullControl","ContainerInherit,ObjectInherit","None","Allow")
    $installAcl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $installDir -AclObject $installAcl

  Copy-Item -LiteralPath $BinaryPath -Destination (Join-Path $installDir "psz-community-agent.exe")
  Copy-Item -LiteralPath $ConfigPath -Destination $configDest

  $configAcl = New-Object System.Security.AccessControl.FileSecurity
  $configAcl.SetAccessRuleProtection($true,$false)
  foreach ($identity in @("SYSTEM","BUILTIN\Administrators")) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"FullControl","Allow")
    $configAcl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $configDest -AclObject $configAcl

  $binaryPathInstalled = Join-Path $installDir "psz-community-agent.exe"
  $binaryAcl = New-Object System.Security.AccessControl.FileSecurity
  $binaryAcl.SetAccessRuleProtection($true,$false)
  foreach ($identity in @("SYSTEM","BUILTIN\Administrators")) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"FullControl","Allow")
    $binaryAcl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $binaryPathInstalled -AclObject $binaryAcl

  & $binaryPathInstalled --check-config --config $configDest
  if ($LASTEXITCODE -ne 0) { throw "Agent configuration validation failed." }

  $bin = '"' + $binaryPathInstalled + '" --config "' + $configDest + '"'
  & $sc create $serviceName 'binPath=' $bin 'start=' 'demand' 'obj=' 'NT AUTHORITY\LocalService' 'DisplayName=' 'Plague-Strike-Zombie Community Agent'
  if ($LASTEXITCODE -ne 0) { throw "Could not create Agent Windows service." }
  $serviceCreated = $true

  & $sc sidtype $serviceName unrestricted
  if ($LASTEXITCODE -ne 0) { throw "Could not enable the Agent-specific service SID." }
  $serviceSidType = (Get-ItemProperty -LiteralPath "HKLM:\SYSTEM\CurrentControlSet\Services\$serviceName" -Name ServiceSidType -ErrorAction Stop).ServiceSidType
  if ($serviceSidType -ne 1) { throw "Agent service SID type is not unrestricted." }
  $serviceSid = (New-Object System.Security.Principal.NTAccount("NT SERVICE\$serviceName")).Translate([System.Security.Principal.SecurityIdentifier])

  $installAcl = Get-Acl -LiteralPath $installDir
  $installAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($serviceSid,"ReadAndExecute","ContainerInherit,ObjectInherit","None","Allow")))
  Set-Acl -LiteralPath $installDir -AclObject $installAcl

  $dataAcl = Get-Acl -LiteralPath $dataDir
  $dataAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($serviceSid,"ReadAndExecute","ContainerInherit,ObjectInherit","None","Allow")))
  Set-Acl -LiteralPath $dataDir -AclObject $dataAcl

  $stateAcl = Get-Acl -LiteralPath $stateDir
  $stateAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($serviceSid,"FullControl","ContainerInherit,ObjectInherit","None","Allow")))
  Set-Acl -LiteralPath $stateDir -AclObject $stateAcl

  $configAcl = Get-Acl -LiteralPath $configDest
  $configAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($serviceSid,"Read","Allow")))
  Set-Acl -LiteralPath $configDest -AclObject $configAcl

  $binaryAcl = Get-Acl -LiteralPath $binaryPathInstalled
  $binaryAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($serviceSid,"ReadAndExecute","Allow")))
  Set-Acl -LiteralPath $binaryPathInstalled -AclObject $binaryAcl

  & $sc description $serviceName "Communicates with Plague-Strike-Zombie Backend and controls the fixed Dedicated Server service."
  if ($LASTEXITCODE -ne 0) { throw "Could not set Agent service description." }
}
catch {
  $failure = $_
  $serviceRemoved = -not $serviceCreated
  if ($serviceCreated) {
    $serviceRemoved = $false
    & $sc stop $serviceName 2>$null | Out-Null
    & $sc delete $serviceName 2>$null | Out-Null
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
      & $sc query $serviceName 2>$null | Out-Null
      if ($LASTEXITCODE -eq 1060) {
        $serviceRemoved = $true
        break
      }
      Start-Sleep -Milliseconds 500
    }
    if (-not $serviceRemoved) {
      Write-Warning "Agent service deletion is still pending or could not be verified; preserving its files and data directory."
    }
  }
  if ($serviceRemoved -and $installCreated) { Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction SilentlyContinue }
  if ($serviceRemoved -and $stateCreated) { Remove-Item -LiteralPath $stateDir -Recurse -Force -ErrorAction SilentlyContinue }
  if ($serviceRemoved -and $dataCreated) { Remove-Item -LiteralPath $dataDir -Recurse -Force -ErrorAction SilentlyContinue }
  throw $failure
}

Write-Warning "The Dedicated Server process must separately grant PROCESS_QUERY_LIMITED_INFORMATION (0x1000) to the Agent service SID. This installer and the SCM DACL helper do not configure that process-object ACL; do not start the Agent until the Dedicated Server launcher provides and verifies it."
$daclHelperPath = Join-Path $PSScriptRoot "grant-dedicated-server-access.ps1"
Write-Output "Agent installed with a per-service SID. Reboot Windows before any service-DACL change so the service SID is active. The helper changes only the SCM service-object DACL. Keep the Agent stopped: the separate game-process-object ACL (PROCESS_QUERY_LIMITED_INFORMATION) is not implemented and must be granted and verified by the future Dedicated Server launcher before the Agent can run. After reboot, preview the SCM DACL with: & '$daclHelperPath'; apply with: & '$daclHelperPath' -Apply."
