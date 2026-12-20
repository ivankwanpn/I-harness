[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$InstallDir,
  [string]$Action = 'Close',
  [double]$GracefulTimeoutSeconds = 12
)

# Installer-only helper. It only considers processes whose ExecutablePath is
# strictly inside the owned install directory passed by Setup. An unrelated
# I-Harness copy or another application is never selected, even if it has the
# same executable name. Exit codes: 0 none, 1 graceful close, 2 forced close,
# 4 still alive/error/invalid input.
$ErrorActionPreference = 'Stop'

function Get-NormalizedInstallDirectory([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { throw 'missing install directory' }
  $full = [System.IO.Path]::GetFullPath($Path)
  if ($full -match '^[A-Za-z]:\\*$') { throw 'drive root is not an install directory' }
  $full = $full.TrimEnd('\')
  if ($full -notmatch '^[A-Za-z]:\\.+') { throw 'invalid install directory' }
  return $full
}

function Get-OwnedProcesses([string]$Directory) {
  $prefix = $Directory + '\'
  $owned = @()
  $processes = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)
  foreach ($item in $processes) {
    $executablePath = $item.ExecutablePath
    if ([string]::IsNullOrWhiteSpace([string]$executablePath)) { continue }
    try {
      $full = [System.IO.Path]::GetFullPath([string]$executablePath)
    } catch {
      continue
    }
    if ($full.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
      $owned += [pscustomobject]@{
        ProcessId = [int]$item.ProcessId
        ExecutablePath = $full
      }
    }
  }
  return $owned
}

function Test-OwnedLiveProcess([int]$ProcessId, [string]$Directory) {
  $prefix = $Directory + '\'
  try {
    $live = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = " + $ProcessId) -ErrorAction Stop
  } catch {
    return $false
  }
  if ($null -eq $live) { return $false }
  $executablePath = $live.ExecutablePath
  if ([string]::IsNullOrWhiteSpace([string]$executablePath)) { return $false }
  try {
    $full = [System.IO.Path]::GetFullPath([string]$executablePath)
  } catch {
    return $false
  }
  return $full.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
}

try {
  if (
    [double]::IsNaN($GracefulTimeoutSeconds) -or
    $GracefulTimeoutSeconds -lt 0 -or
    $GracefulTimeoutSeconds -gt 60
  ) {
    throw 'invalid graceful timeout'
  }
  $directory = Get-NormalizedInstallDirectory $InstallDir
  if ($Action -ne 'Close' -and $Action -ne 'Status') {
    throw 'invalid action'
  }

  if ($Action -eq 'Status') {
    $present = @(Get-OwnedProcesses $directory)
    if ($present.Count -eq 0) {
      $message = 'none'
      $exitCode = 0
    } else {
      $message = 'running'
      $exitCode = 1
    }
  } else {
    $initial = @(Get-OwnedProcesses $directory)
    if ($initial.Count -eq 0) {
      $message = 'none'
      $exitCode = 0
    } else {
      $mainPath = [System.IO.Path]::GetFullPath((Join-Path $directory 'I-Harness.exe'))
      # A tray-enabled window treats WM_CLOSE as hide. Ask the same live
      # installation to drain only when idle. Never force a background job.
      $trayAware = [System.IO.File]::Exists((Join-Path $directory 'resources\app\src\desktop-background.cjs'))
      $requested = $false
      foreach ($entry in $initial) {
        if (-not [string]::Equals([string]$entry.ExecutablePath, $mainPath, [System.StringComparison]::OrdinalIgnoreCase)) {
          continue
        }
        try {
          $process = Get-Process -Id $entry.ProcessId -ErrorAction Stop
          if ($trayAware) {
            try {
              if (-not $requested -and [string]::Equals($process.Path, $mainPath, [System.StringComparison]::OrdinalIgnoreCase)) {
                $requested = $true
                Start-Process -FilePath $mainPath -WorkingDirectory $directory -ArgumentList '--prepare-update' -WindowStyle Hidden -ErrorAction Stop
              }
            } finally {
              $process.Dispose()
            }
            continue
          }
          try {
            [void]$process.CloseMainWindow()
          } catch {
          }
          try {
            $process.Dispose()
          } catch {
          }
        } catch {
          # The process exited between enumeration and CloseMainWindow.
        }
      }

      $graceMilliseconds = [int][System.Math]::Ceiling($GracefulTimeoutSeconds * 1000)
      $deadline = [System.DateTime]::UtcNow.AddMilliseconds($graceMilliseconds)
      $graceful = $false
      while ($true) {
        $remaining = @(Get-OwnedProcesses $directory)
        if ($remaining.Count -eq 0) {
          $graceful = $true
          break
        }
        $now = [System.DateTime]::UtcNow
        if ($now -ge $deadline) { break }
        $wait = [int][System.Math]::Ceiling([System.Math]::Min(200, ($deadline - $now).TotalMilliseconds))
        if ($wait -lt 1) { $wait = 1 }
        Start-Sleep -Milliseconds $wait
      }

      if ($graceful) {
        $message = 'closed'
        $exitCode = 1
      } elseif ($trayAware) {
        $message = 'busy'
        $exitCode = 4
      } else {
        # Only still-verified owned PIDs may be force-terminated. Re-check the
        # executable path right before each termination to avoid PID races.
        $forceDeadline = [System.DateTime]::UtcNow.AddMilliseconds(5000)
        $gone = $false
        while ($true) {
          $current = @(Get-OwnedProcesses $directory)
          if ($current.Count -eq 0) {
            $gone = $true
            break
          }
          foreach ($entry in $current) {
            if (-not (Test-OwnedLiveProcess $entry.ProcessId $directory)) { continue }
            try {
              Stop-Process -Id $entry.ProcessId -Force -ErrorAction Stop
            } catch {
              # A concurrent exit is harmless; access denied is reported by the
              # final verification below as exit 4 instead of false success.
            }
          }
          $now = [System.DateTime]::UtcNow
          if ($now -ge $forceDeadline) { break }
          Start-Sleep -Milliseconds 150
        }
        if ($gone) {
          $message = 'terminated'
          $exitCode = 2
        } else {
          $message = 'stuck'
          $exitCode = 4
        }
      }
    }
  }
} catch {
  $message = 'error'
  $exitCode = 4
}

Write-Output $message
exit $exitCode
