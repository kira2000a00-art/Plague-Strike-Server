param(
  [Parameter(Mandatory=$true)][string]$ConfigPath,
  [string]$BinaryPath = (Join-Path $PSScriptRoot "..\psz-community-agent.exe")
)
$ErrorActionPreference = "Stop"
$serviceName = "psz-community-agent"
$serverServiceName = "PlagueStrikeDedicatedServer"
$installDir = Join-Path $env:ProgramFiles "PlagueStrike\Agent"
$dataDir = Join-Path $env:ProgramData "PlagueStrike\Agent"
$configDest = Join-Path $dataDir "config.json"
$statePath = Join-Path $dataDir "state.json"
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Run installer from an elevated PowerShell session." }
if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) { throw "Config file not found." }
if (-not (Test-Path -LiteralPath $BinaryPath -PathType Leaf)) { throw "Agent binary not found; build psz-community-agent.exe first." }
if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) { throw "Agent service already exists; refusing to overwrite." }
if (-not (Get-Service -Name $serverServiceName -ErrorAction SilentlyContinue)) { throw "Required Dedicated Server service '$serverServiceName' does not exist." }
New-Item -ItemType Directory -Force -Path $installDir,$dataDir | Out-Null
Copy-Item -LiteralPath $BinaryPath -Destination (Join-Path $installDir "psz-community-agent.exe")
Copy-Item -LiteralPath $ConfigPath -Destination $configDest
$acl = New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true,$false)
foreach ($identity in @("SYSTEM","BUILTIN\Administrators","NT AUTHORITY\LOCAL SERVICE")) {
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"FullControl","ContainerInherit,ObjectInherit","None","Allow")
  $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $dataDir -AclObject $acl
$configAcl = New-Object System.Security.AccessControl.FileSecurity
$configAcl.SetAccessRuleProtection($true,$false)
foreach ($identity in @("SYSTEM","BUILTIN\\Administrators","NT AUTHORITY\\LOCAL SERVICE")) {
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"FullControl","Allow")
  $configAcl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $configDest -AclObject $configAcl
$binaryAcl = Get-Acl -LiteralPath (Join-Path $installDir "psz-community-agent.exe")
$binaryAcl.SetAccessRuleProtection($true,$false)
foreach ($identity in @("SYSTEM","BUILTIN\Administrators","NT AUTHORITY\LOCAL SERVICE")) {
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity,"ReadAndExecute","Allow")
  $binaryAcl.AddAccessRule($rule)
}
Set-Acl -LiteralPath (Join-Path $installDir "psz-community-agent.exe") -AclObject $binaryAcl
& (Join-Path $installDir "psz-community-agent.exe") --check-config --config $configDest
if ($LASTEXITCODE -ne 0) { throw "Agent configuration validation failed." }
$bin = '"' + (Join-Path $installDir "psz-community-agent.exe") + '" --config "' + $configDest + '"'
& "$env:WINDIR\System32\sc.exe" create $serviceName 'binPath=' $bin 'start=' 'auto' 'obj=' 'NT AUTHORITY\LocalService' 'DisplayName=' 'Plague-Strike-Zombie Community Agent'
if ($LASTEXITCODE -ne 0) { throw "Could not create Agent Windows service." }
& "$env:WINDIR\System32\sc.exe" description $serviceName "Communicates with Plague-Strike-Zombie Backend and controls the fixed Dedicated Server service."
if ($LASTEXITCODE -ne 0) { throw "Could not set Agent service description." }
Write-Output "Agent installed. Service start is intentionally deferred until SCM permissions for the Dedicated Server service are verified."
