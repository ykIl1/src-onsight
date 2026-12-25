param([string]$ExtensionPath,[string]$CodePath)
$ErrorActionPreference='Stop'
$project = Split-Path $PSScriptRoot
if (!$ExtensionPath) { $ExtensionPath=$project }
$code = if ($CodePath) { $CodePath } else { Join-Path (Split-Path (Split-Path (Get-Command code.cmd).Source)) 'Code.exe' }
$dir=Join-Path ([IO.Path]::GetTempPath()) ('source-onsight-host-'+[guid]::NewGuid().ToString('N'))
$work=Join-Path $dir 'sample'
New-Item -ItemType Directory -Path $work | Out-Null
Copy-Item -Path "$PSScriptRoot\*.c","$PSScriptRoot\*.cpp","$PSScriptRoot\*.s" -Destination $work
$old=$env:SOURCE_ONSIGHT_TEST
$env:SOURCE_ONSIGHT_TEST='1'
$env:SOURCE_ONSIGHT_LOG=Join-Path $dir 'result.log'
Write-Host $dir
try {
  $arguments=@('--new-window','--disable-extensions','--disable-workspace-trust','--skip-welcome','--skip-release-notes','--disable-updates','--disable-telemetry',
   "--user-data-dir=""$dir\user""","--extensions-dir=""$dir\extensions""","--extensionDevelopmentPath=""$ExtensionPath""","--extensionTestsPath=""$PSScriptRoot\host.cjs""","""$work""")
  $proc = Start-Process -FilePath $code -ArgumentList $arguments -WindowStyle Hidden -PassThru -RedirectStandardOutput "$dir\stdout.txt" -RedirectStandardError "$dir\stderr.txt"
  # Windows PowerShell 5 needs a retained process handle to report ExitCode after exit.
  $null = $proc.Handle
  $done=$proc.WaitForExit(90000)
  if (Test-Path $env:SOURCE_ONSIGHT_LOG) { Get-Content $env:SOURCE_ONSIGHT_LOG -Encoding UTF8 }
  if (!$done -or $proc.ExitCode -ne 0 -or !(Test-Path $env:SOURCE_ONSIGHT_LOG) -or (Get-Content $env:SOURCE_ONSIGHT_LOG -Tail 1) -ne 'PASS') {
    Get-Content "$dir\stderr.txt" -Tail 12
    Get-Content "$dir\stdout.txt" -Tail 12
    throw "Extension host tests failed (finished=$done, exit=$($proc.ExitCode)). See $dir"
  }
} finally {
  $env:SOURCE_ONSIGHT_TEST=$old
  Remove-Item Env:SOURCE_ONSIGHT_LOG -ErrorAction SilentlyContinue
}
