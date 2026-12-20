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
$statePath = Join-Path $dataDir "state.json"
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

  Copy-Item -LiteralPath $BinaryPath -Destination (Join-Path $installDir "psz-community-agent.exe")
  Copy-Item -LiteralPath $ConfigPath -Destination $configDest

  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($identity in @("SYSTEM","BUILTIN\Administrators")) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"FullControl","ContainerInherit,ObjectInherit","None","Allow")
    $acl.AddAccessRule($rule)
  }
  $directoryReadRule = New-Object System.Security.AccessControl.FileSystemAccessRule("NT AUTHORITY\LOCAL SERVICE","ReadAndExecute","ContainerInherit,ObjectInherit","None","Allow")
  $acl.AddAccessRule($directoryReadRule)
  Set-Acl -LiteralPath $dataDir -AclObject $acl

  $stateAcl = New-Object System.Security.AccessControl.DirectorySecurity
  $stateAcl.SetAccessRuleProtection($true,$false)
  foreach ($identity in @("SYSTEM","BUILTIN\Administrators","NT AUTHORITY\LOCAL SERVICE")) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"FullControl","ContainerInherit,ObjectInherit","None","Allow")
    $stateAcl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $stateDir -AclObject $stateAcl

  $configAcl = New-Object System.Security.AccessControl.FileSecurity
  $configAcl.SetAccessRuleProtection($true,$false)
  foreach ($identity in @("SYSTEM","BUILTIN\Administrators")) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"FullControl","Allow")
    $configAcl.AddAccessRule($rule)
  }
  $serviceReadRule = New-Object System.Security.AccessControl.FileSystemAccessRule("NT AUTHORITY\LOCAL SERVICE","Read","Allow")
  $configAcl.AddAccessRule($serviceReadRule)
  Set-Acl -LiteralPath $configDest -AclObject $configAcl

  $binaryPathInstalled = Join-Path $installDir "psz-community-agent.exe"
  $binaryAcl = Get-Acl -LiteralPath $binaryPathInstalled
  $binaryAcl.SetAccessRuleProtection($true,$false)
  foreach ($identity in @("SYSTEM","BUILTIN\Administrators","NT AUTHORITY\LOCAL SERVICE")) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"ReadAndExecute","Allow")
    $binaryAcl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $binaryPathInstalled -AclObject $binaryAcl

  & $binaryPathInstalled --check-config --config $configDest
  if ($LASTEXITCODE -ne 0) { throw "Agent configuration validation failed." }

  $bin = '"' + $binaryPathInstalled + '" --config "' + $configDest + '"'
  & $sc create $serviceName 'binPath=' $bin 'start=' 'demand' 'obj=' 'NT AUTHORITY\LocalService' 'DisplayName=' 'Plague-Strike-Zombie Community Agent'
  if ($LASTEXITCODE -ne 0) { throw "Could not create Agent Windows service." }
  $serviceCreated = $true

  & $sc description $serviceName "Communicates with Plague-Strike-Zombie Backend and controls the fixed Dedicated Server service."
  if ($LASTEXITCODE -ne 0) { throw "Could not set Agent service description." }
}
catch {
  $failure = $_
  $serviceRemoved = $true
  if ($serviceCreated) {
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

Write-Output "Agent installed. Service start is intentionally deferred until SCM permissions for the Dedicated Server service are verified."
