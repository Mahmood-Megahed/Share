<#
.SYNOPSIS
Interactive LanShare setup for Windows PowerShell 5.1 or newer.
.DESCRIPTION
Run from a normal PowerShell window:
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup-windows.ps1
Only the firewall change requests UAC elevation. Shortcuts belong to the current
user. Startup runs the existing launcher at sign-in; Node.js 24 and installed npm
dependencies are required. No network profile is changed automatically.
#>
[CmdletBinding()]
param([switch]$FirewallOnly)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $PSScriptRoot 'start-lanshare.cmd'
$ruleName = 'LanShare-Private-TCP-8787'

function Test-LanShareFirewall {
    $rules = @(Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue)
    if ($rules.Count -ne 1) { return $false }
    $rule = $rules[0]
    $port = $rule | Get-NetFirewallPortFilter
    return ($rule.Enabled -eq 'True' -and $rule.Direction -eq 'Inbound' -and
        $rule.Action -eq 'Allow' -and $rule.Profile -eq 'Private' -and
        $port.Protocol -eq 'TCP' -and $port.LocalPort -eq '8787')
}
function Set-LanShareFirewall {
    if (Test-LanShareFirewall) {
        Write-Host 'Verified: LanShare TCP 8787 is allowed on Private networks only.'
        return
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        Write-Host 'Windows will request administrator permission for the firewall rule only.'
        $arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -FirewallOnly' -f $PSCommandPath
        $process = Start-Process powershell.exe -Verb RunAs -ArgumentList $arguments -Wait -PassThru
        if ($process.ExitCode -ne 0 -or -not (Test-LanShareFirewall)) { throw 'Firewall setup was cancelled or could not be verified.' }
        Write-Host 'Private-only firewall rule verified.'
        return
    }
    $existing = Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue
    if ($existing) {
        $existing | Set-NetFirewallRule -Enabled True -Direction Inbound -Action Allow -Profile Private
        $existing | Get-NetFirewallPortFilter | Set-NetFirewallPortFilter -Protocol TCP -LocalPort 8787
    } else {
        New-NetFirewallRule -Name $ruleName -DisplayName 'LanShare (Private TCP 8787)' -Direction Inbound -Action Allow -Enabled True -Profile Private -Protocol TCP -LocalPort 8787 | Out-Null
    }
    if (-not (Test-LanShareFirewall)) { throw 'Firewall rule verification failed.' }
    Write-Host 'Private-only firewall rule verified. Public networks remain blocked by this rule.'
}
function New-LanShareShortcut([string]$directory) {
    if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw "Launcher not found: $launcher" }
    $path = Join-Path $directory 'LanShare.lnk'
    if (Test-Path -LiteralPath $path) {
        $existing = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
        Write-Host "Existing shortcut target: $($existing.TargetPath)"
        if ((Read-Host 'Replace this shortcut? [y/N]') -notmatch '^[yY]$') { return }
    }
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
    $shortcut.TargetPath = $launcher
    $shortcut.WorkingDirectory = $root
    $shortcut.Description = 'Start the LanShare local server'
    $shortcut.Save()
    Write-Host "Created $path"
}
if ($FirewallOnly) {
    try { Set-LanShareFirewall; exit 0 } catch { Write-Error $_ -ErrorAction Continue; exit 1 }
}
while ($true) {
    Write-Host "`nLanShare v1.0.0 Windows setup"
    Write-Host '1. Add / verify Private-only firewall rule (TCP 8787)'
    Write-Host '2. Create Desktop shortcut'
    Write-Host '3. Add Startup shortcut (start at Windows sign-in)'
    Write-Host '4. Remove Startup shortcut'
    Write-Host '0. Exit'
    try {
        switch (Read-Host 'Choose an option') {
            '1' { Set-LanShareFirewall }
            '2' { New-LanShareShortcut ([Environment]::GetFolderPath('Desktop')) }
            '3' { New-LanShareShortcut ([Environment]::GetFolderPath('Startup')) }
            '4' {
                $path = Join-Path ([Environment]::GetFolderPath('Startup')) 'LanShare.lnk'
                if (Test-Path -LiteralPath $path) {
                    $existing = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
                    Write-Host "Startup shortcut target: $($existing.TargetPath)"
                    if ((Read-Host 'Remove this Startup shortcut? [y/N]') -match '^[yY]$') { Remove-Item -LiteralPath $path; Write-Host 'Startup shortcut removed.' }
                } else { Write-Host 'No LanShare Startup shortcut exists.' }
            }
            '0' { return }
            default { Write-Host 'Choose 0, 1, 2, 3 or 4.' }
        }
    } catch { Write-Warning $_.Exception.Message }
}
