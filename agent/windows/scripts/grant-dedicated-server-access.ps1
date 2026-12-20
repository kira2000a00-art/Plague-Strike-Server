param([switch]$Apply)
$ErrorActionPreference = "Stop"
$agentServiceName = "psz-community-agent"
$serverServiceName = "PlagueStrikeDedicatedServer"
$sc = "$env:WINDIR\System32\sc.exe"
$requiredRights = 0x0034 # SERVICE_QUERY_STATUS | SERVICE_START | SERVICE_STOP

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "Run from an elevated PowerShell session."
}
if (-not (Get-Service -Name $agentServiceName -ErrorAction SilentlyContinue)) {
  throw "Agent service '$agentServiceName' does not exist. Install the Agent first."
}
if (-not (Get-Service -Name $serverServiceName -ErrorAction SilentlyContinue)) {
  throw "Dedicated Server service '$serverServiceName' does not exist."
}
$serverService = Get-CimInstance -ClassName Win32_Service -Filter "Name='$serverServiceName'"
if ($null -eq $serverService -or $serverService.StartName -notin @("NT AUTHORITY\\LocalService", "LocalService")) {
  throw "The Dedicated Server service must run as NT AUTHORITY\\LocalService for the Agent's process-generation inspection."
}
$agentService = Get-Service -Name $agentServiceName
if ($agentService.Status -ne [System.ServiceProcess.ServiceControllerStatus]::Stopped) {
  throw "Stop the Agent service before changing the Dedicated Server service DACL."
}
$sidType = (Get-ItemProperty -LiteralPath "HKLM:\SYSTEM\CurrentControlSet\Services\$agentServiceName" -Name ServiceSidType -ErrorAction Stop).ServiceSidType
if ($sidType -ne 1) {
  throw "Agent service SID must be UNRESTRICTED before granting service access."
}
$serviceSid = (New-Object System.Security.Principal.NTAccount("NT SERVICE\$agentServiceName")).Translate([System.Security.Principal.SecurityIdentifier])

function Get-ServiceSddl {
  param([string]$Name)
  $lines = @(& $sc sdshow $Name)
  if ($LASTEXITCODE -ne 0) { throw "Could not read the security descriptor for service '$Name'." }
  $sddl = ($lines | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^(O:|G:|D:)' }) -join ""
  if ([string]::IsNullOrWhiteSpace($sddl) -or $sddl -notmatch 'D:') {
    throw "SCM did not return a parseable service security descriptor for '$Name'."
  }
  return $sddl
}

function Get-AgentServiceRights {
  param([string]$Sddl, [System.Security.Principal.SecurityIdentifier]$Sid)
  $descriptor = New-Object System.Security.AccessControl.RawSecurityDescriptor($Sddl)
  $dacl = $descriptor.DiscretionaryAcl
  if ($null -eq $dacl) { throw "Target service has a NULL DACL; refusing to modify it automatically." }

  $granted = 0
  $blockedAccessMask = 0x0034 -bor 0x10000000 -bor 0x20000000 -bor 0x80000000
  $blockedSids = @(
    $Sid.Value,
    "S-1-1-0",       # Everyone
    "S-1-5-11",      # Authenticated Users
    "S-1-5-19",      # LocalService
    "S-1-5-32-545"   # Builtin Users
  )
  foreach ($ace in $dacl) {
    if ($ace -isnot [System.Security.AccessControl.QualifiedAce]) { continue }
    if ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessDenied -and
        $blockedSids -contains $ace.SecurityIdentifier.Value -and
        ($ace.AccessMask -band $blockedAccessMask) -ne 0) {
      throw "A deny ACE affecting the Agent identity intersects SERVICE_QUERY_STATUS, SERVICE_START, or SERVICE_STOP. Review the DACL manually; no change was made."
    }
    if ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessAllowed -and
        $ace.SecurityIdentifier -eq $Sid) {
      $granted = $granted -bor $ace.AccessMask
    }
  }
  return [pscustomobject]@{ Descriptor = $descriptor; Dacl = $dacl; Granted = ($granted -band $requiredRights) }
}

$sddl = Get-ServiceSddl -Name $serverServiceName
$state = Get-AgentServiceRights -Sddl $sddl -Sid $serviceSid
$missing = $requiredRights -band (-bnot $state.Granted)

if ($missing -eq 0) {
  Write-Output "The Agent service SID already has SERVICE_QUERY_STATUS, SERVICE_START and SERVICE_STOP. No DACL change is required."
  exit 0
}

# Keep the DACL canonical: explicit ACEs must precede inherited ACEs, and explicit deny ACEs must precede explicit allow ACEs.
$firstExplicitAllow = $state.Dacl.Count
$seenExplicitAllow = $false
$seenInherited = $false
for ($i = 0; $i -lt $state.Dacl.Count; $i++) {
  $ace = $state.Dacl[$i]
  if (($ace.AceFlags -band [System.Security.AccessControl.AceFlags]::Inherited) -ne 0) { $seenInherited = $true; continue }
  if ($seenInherited) { throw "Target service DACL has explicit ACEs after inherited ACEs. Review it manually; no change was made." }
  if ($ace -isnot [System.Security.AccessControl.QualifiedAce]) { continue }
  if ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessAllowed) {
    if (-not $seenExplicitAllow) { $firstExplicitAllow = $i }
    $seenExplicitAllow = $true
  } elseif ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessDenied -and $seenExplicitAllow) {
    throw "Target service DACL is not in canonical explicit deny/allow order. Review it manually; no change was made."
  }
}
if (-not $seenExplicitAllow) {
  for ($i = 0; $i -lt $state.Dacl.Count; $i++) {
    if (($state.Dacl[$i].AceFlags -band [System.Security.AccessControl.AceFlags]::Inherited) -ne 0) {
      $firstExplicitAllow = $i
      break
    }
  }
}

$ace = New-Object System.Security.AccessControl.CommonAce(
  [System.Security.AccessControl.AceFlags]::None,
  [System.Security.AccessControl.AceQualifier]::AccessAllowed,
  $missing,
  $serviceSid,
  $false,
  $null
)
$state.Dacl.InsertAce($firstExplicitAllow, $ace)
$updatedSddl = $state.Descriptor.GetSddlForm([System.Security.AccessControl.AccessControlSections]::All)

Write-Output "Target service: $serverServiceName"
Write-Output "Agent identity: NT SERVICE\$agentServiceName ($($serviceSid.Value))"
Write-Output ("Only missing rights will be added: 0x{0:X4} (SERVICE_QUERY_STATUS=0x0004, SERVICE_START=0x0010, SERVICE_STOP=0x0020)." -f $missing)
if (-not $Apply) {
  Write-Output "Preview only. No service security descriptor was changed. Re-run with -Apply after reviewing this host's service security policy."
  exit 0
}

& $sc sdset $serverServiceName $updatedSddl
if ($LASTEXITCODE -ne 0) { throw "SCM rejected the Dedicated Server DACL update." }

$verifiedSddl = Get-ServiceSddl -Name $serverServiceName
$verified = Get-AgentServiceRights -Sddl $verifiedSddl -Sid $serviceSid
if (($verified.Granted -band $requiredRights) -ne $requiredRights) {
  throw "Post-update verification failed: the Agent service SID does not have all required service-control rights."
}
Write-Output "Verified: the Agent-specific service SID has only the requested SERVICE_QUERY_STATUS, SERVICE_START and SERVICE_STOP rights added."
