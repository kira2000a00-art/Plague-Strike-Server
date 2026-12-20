param([switch]$Apply,[switch]$Revoke)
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
  $genericAccessMask = 0xF0000000
  $blockedAccessMask = 0x0034 -bor 0x10000000 -bor 0x20000000 -bor 0x40000000 -bor 0x80000000
  $blockedSids = @(
    $Sid.Value,
    "S-1-1-0",       # Everyone
    "S-1-5-11",      # Authenticated Users
    "S-1-5-19",      # LocalService
    "S-1-5-32-545"   # Builtin Users
  )
  $sharedControlMask = 0x0172 -bor 0x0030 -bor 0x00010000 -bor 0x00040000 -bor 0x00080000 -bor 0x10000000 -bor 0x20000000 -bor 0x40000000 -bor 0x80000000
  $sharedControlSids = @("S-1-1-0","S-1-5-11","S-1-5-19","S-1-5-32-545")
  foreach ($ace in $dacl) {
    if ($ace -isnot [System.Security.AccessControl.QualifiedAce]) { continue }
    if ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessDenied -and
        $blockedSids -contains $ace.SecurityIdentifier.Value -and
        ($ace.AccessMask -band $blockedAccessMask) -ne 0) {
      throw "A deny ACE affecting the Agent identity intersects SERVICE_QUERY_STATUS, SERVICE_START, or SERVICE_STOP. Review the DACL manually; no change was made."
    }
    if ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessAllowed -and
        $sharedControlSids -contains $ace.SecurityIdentifier.Value -and
        ($ace.AccessMask -band $sharedControlMask) -ne 0) {
      throw ("Target service DACL grants shared SID {0} control rights (ACE mask 0x{1:X8}); remove or narrow that ACE manually before adding Agent access." -f $ace.SecurityIdentifier.Value,$ace.AccessMask)
    }
    if ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessAllowed -and
        $ace.SecurityIdentifier -eq $Sid) {
      if (($ace.AccessMask -band $genericAccessMask) -ne 0 -or
          ($ace.AccessMask -band (-bnot $requiredRights)) -ne 0) {
        throw "Agent SID has a generic or additional allow ACE; review and narrow it manually before adding or revoking lifecycle rights."
      }
      if (($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback -or
           ($ace.AceFlags -band [System.Security.AccessControl.AceFlags]::Inherited) -ne 0)) {
        throw "Agent SID rights are stored in an unsupported or inherited ACE; manual DACL review is required."
      }
      $granted = $granted -bor $ace.AccessMask
    }
  }
  return [pscustomobject]@{ Descriptor = $descriptor; Dacl = $dacl; Granted = ($granted -band $requiredRights) }
}

$sddl = Get-ServiceSddl -Name $serverServiceName

if ($Revoke) {
  $descriptor = New-Object System.Security.AccessControl.RawSecurityDescriptor($sddl)
  $dacl = $descriptor.DiscretionaryAcl
  if ($null -eq $dacl) {
    throw "Target service has a NULL DACL, which grants unrestricted access. Revocation cannot be verified; refusing to continue uninstall."
  }
  $removedRights = 0
  for ($i = $dacl.Count - 1; $i -ge 0; $i--) {
    $ace = $dacl[$i]
    if ($ace -isnot [System.Security.AccessControl.QualifiedAce]) { continue }
    if ($ace.AceQualifier -ne [System.Security.AccessControl.AceQualifier]::AccessAllowed -or $ace.SecurityIdentifier -ne $serviceSid) { continue }
    if (($ace.AccessMask -band 0xF0000000) -ne 0 -or
        ($ace.AccessMask -band (-bnot $requiredRights)) -ne 0) {
      throw "Agent SID has a generic or additional allow ACE; manual DACL review is required before revocation."
    }
    if ($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback -or
        ($ace.AceFlags -band [System.Security.AccessControl.AceFlags]::Inherited) -ne 0) {
      throw "Agent SID rights are stored in an unsupported or inherited ACE; manual DACL review is required."
    }
    $overlap = $ace.AccessMask -band $requiredRights
    if ($overlap -eq 0) { continue }
    $removedRights = $removedRights -bor $overlap
    $dacl.RemoveAce($i)
  }
  if ($removedRights -eq 0) {
    Write-Output "No explicit Agent service SID lifecycle ACE was found; no DACL change is required."
    return
  }
  $updatedSddl = $descriptor.GetSddlForm([System.Security.AccessControl.AccessControlSections]::All)
  Write-Output ("Only Agent SID rights will be removed: 0x{0:X4} (SERVICE_QUERY_STATUS=0x0004, SERVICE_START=0x0010, SERVICE_STOP=0x0020)." -f $removedRights)
  if (-not $Apply) {
    Write-Output "Revoke preview only. No service security descriptor was changed. Re-run with -Revoke -Apply to remove these rights."
    return
  }
  & $sc sdset $serverServiceName $updatedSddl
  if ($LASTEXITCODE -ne 0) { throw "SCM rejected the Dedicated Server DACL revocation." }
  $verifiedSddl = Get-ServiceSddl -Name $serverServiceName
  $verifiedDescriptor = New-Object System.Security.AccessControl.RawSecurityDescriptor($verifiedSddl)
  $remainingAllowed = $false
  foreach ($verifyAce in $verifiedDescriptor.DiscretionaryAcl) {
    if ($verifyAce -is [System.Security.AccessControl.QualifiedAce] -and
        $verifyAce.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessAllowed -and
        $verifyAce.SecurityIdentifier -eq $serviceSid) {
      $remainingAllowed = $true
    }
  }
  if ($remainingAllowed) {
    throw "Post-revocation verification failed: an explicit allow ACE for the Agent service SID remains."
  }
  Write-Output "Verified: Agent service SID query/start/stop rights were removed from the Dedicated Server service DACL."
  return
}

$state = Get-AgentServiceRights -Sddl $sddl -Sid $serviceSid
$missing = $requiredRights -band (-bnot $state.Granted)

if ($missing -eq 0) {
  Write-Output "The Agent service SID already has SERVICE_QUERY_STATUS, SERVICE_START and SERVICE_STOP. No DACL change is required."
  return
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
  return
}

& $sc sdset $serverServiceName $updatedSddl
if ($LASTEXITCODE -ne 0) { throw "SCM rejected the Dedicated Server DACL update." }

$verifiedSddl = Get-ServiceSddl -Name $serverServiceName
$verified = Get-AgentServiceRights -Sddl $verifiedSddl -Sid $serviceSid
if (($verified.Granted -band $requiredRights) -ne $requiredRights) {
  throw "Post-update verification failed: the Agent service SID does not have all required service-control rights."
}
Write-Output "Verified: the Agent-specific service SID has only the requested SERVICE_QUERY_STATUS, SERVICE_START and SERVICE_STOP rights added."
