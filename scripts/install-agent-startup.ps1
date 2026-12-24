param(
  [string]$TaskName = 'Codelexa Local Agent'
)

$ErrorActionPreference = 'Stop'

function Test-IsAdministrator {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]$identity
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-IsAdministrator)) {
  $arguments = @(
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', ('"' + $PSCommandPath + '"'),
    '-TaskName', ('"' + $TaskName + '"')
  )
  Start-Process -FilePath 'powershell.exe' -ArgumentList $arguments -Verb RunAs
  exit 0
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$agentScript = Join-Path $projectRoot 'scripts\start-local-agent.js'
$envFile = Join-Path $projectRoot '.env'

if (-not (Test-Path -LiteralPath $agentScript)) {
  throw "Local agent script not found: $agentScript"
}
if (-not (Test-Path -LiteralPath $envFile)) {
  throw 'Codelexa .env is missing.'
}

$envText = Get-Content -LiteralPath $envFile -Raw
foreach ($name in @('CODELEXA_CLOUD_URL', 'CODELEXA_RELAY_SECRET', 'CODELEXA_DESKTOP_THREAD_ID')) {
  if ($envText -notmatch ('(?m)^' + [regex]::Escape($name) + '=\S+')) {
    throw "$name must be configured before installing the startup task."
  }
}

$node = (Get-Command node.exe -ErrorAction Stop).Source
$userName = "$env:COMPUTERNAME\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute $node -Argument ('"' + $agentScript + '"') -WorkingDirectory $projectRoot
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId $userName -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

  $lockPath = Join-Path $env:LOCALAPPDATA 'Codelexa\relay-agent.lock'
  $deadline = (Get-Date).AddSeconds(10)
  while (Test-Path -LiteralPath $lockPath) {
    $rawLock = Get-Content -LiteralPath $lockPath -Raw -ErrorAction SilentlyContinue
    $ownerPid = 0
    if ($rawLock -match '^(\d+):') {
      $ownerPid = [int]$matches[1]
    }

    if ($ownerPid -le 0 -or -not (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue)) {
      break
    }
    if ((Get-Date) -ge $deadline) {
      throw "Previous Codelexa agent did not exit within 10 seconds (PID $ownerPid)."
    }
    Start-Sleep -Milliseconds 250
  }

  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Starts the Codelexa outbound Railway agent at Windows boot under the same local user profile using S4U, without storing a password.' -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 3

$task = Get-ScheduledTask -TaskName $TaskName
$info = Get-ScheduledTaskInfo -TaskName $TaskName
Write-Host ''
Write-Host 'Codelexa startup task installed.'
Write-Host ('Task: ' + $TaskName)
Write-Host ('State: ' + $task.State)
Write-Host ('Logon type: ' + $task.Principal.LogonType)
Write-Host ('Last result: ' + $info.LastTaskResult)
Write-Host 'It starts immediately when Windows boots, before interactive sign-in, without storing a password.'
