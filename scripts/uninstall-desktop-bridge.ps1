[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$taskName = 'Codelexa Desktop Bridge'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}
Write-Host 'Codelexa Desktop Bridge task removed.'
