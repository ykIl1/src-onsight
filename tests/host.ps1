param([string]$ExtensionPath,[string]$CodePath,[string]$ClangdExtensionPath,[string]$ClangdPath)
$ErrorActionPreference='Stop'
$project = Split-Path $PSScriptRoot
if (!$ExtensionPath) { $ExtensionPath=$project }
$code = if ($CodePath) { $CodePath } else { Join-Path (Split-Path (Split-Path (Get-Command code.cmd).Source)) 'Code.exe' }
$dir=Join-Path ([IO.Path]::GetTempPath()) ('source-onsight-host-'+[guid]::NewGuid().ToString('N'))
$work=Join-Path $dir 'sample'
New-Item -ItemType Directory -Path $work | Out-Null
Copy-Item -Path "$PSScriptRoot\*.c","$PSScriptRoot\*.cpp","$PSScriptRoot\*.s" -Destination $work
'-DSWITCH_BUILD=0' | Set-Content -Encoding ascii -LiteralPath "$work\compile_flags.txt"
'int board_before;' | Set-Content -Encoding ascii -LiteralPath "$work\board.def"
'int other_target(void) { return 42; }' | Set-Content -Encoding ascii -LiteralPath "$work\provider.c"
'int other_call(void) { return other_target(); }' | Set-Content -Encoding ascii -LiteralPath "$work\client.c"
@('#include "board.def"', '#include "later.def"', '#if SWITCH_BUILD', 'int switch_enabled;', '#else', 'int switch_disabled;', '#endif') | Set-Content -Encoding ascii -LiteralPath "$work\options.c"
@(
  'int leaf(void) { return 0; }',
  'int branch_a(void) { return leaf(); }',
  'int branch_b(void) { return leaf(); }',
  'int tree_root(void) { return branch_a()+branch_b(); }'
) | Set-Content -Encoding ascii -LiteralPath "$work\batch.c"
$old=$env:SOURCE_ONSIGHT_TEST
$oldClangd=$env:SOURCE_ONSIGHT_TEST_CLANGD
$env:SOURCE_ONSIGHT_TEST='1'
$env:SOURCE_ONSIGHT_LOG=Join-Path $dir 'result.log'
Write-Host $dir
try {
  if ($ClangdExtensionPath -or $ClangdPath) {
    if (!$ClangdExtensionPath) { throw 'Supply -ClangdExtensionPath with the official vscode-clangd extension directory' }
    $official=(Resolve-Path -LiteralPath $ClangdExtensionPath).Path
    $manifest=Get-Content -Raw -LiteralPath (Join-Path $official 'package.json') | ConvertFrom-Json
    if ($manifest.publisher -ne 'llvm-vs-code-extensions' -or $manifest.name -ne 'vscode-clangd') { throw 'Expected the official vscode-clangd extension' }
    $settings=Join-Path $dir 'user\User'
    New-Item -ItemType Directory -Path $settings | Out-Null
    $clangd=if ($ClangdPath) { (Resolve-Path -LiteralPath $ClangdPath).Path } else { (Get-Command clangd.exe -CommandType Application -ErrorAction Stop).Source }
    # Configure only the official extension, in this test profile.
    @{ 'clangd.path'=$clangd; 'clangd.checkUpdates'=$false; 'clangd.arguments'=@('-j=2') } |
      ConvertTo-Json | Set-Content -LiteralPath "$settings\settings.json" -Encoding utf8
    @(
      'struct Reading { int value; }; int adjust(int n) { return n+1; }',
      'Reading operator+(Reading a, Reading b) { return {adjust(a.value)+b.value}; }',
      'int measure(Reading a, Reading b) { return (a + b).value; }',
      '#define DECLARE_READER(NAME) int read_##NAME(int i) { return i; }',
      'DECLARE_READER(board)',
      'int run(int x) { return read_board(x); }',
      'int start_clock(int);',
      'int start_clock(int p) { return p; }',
      'int read_clock(int v) { return start_clock(v); }'
    ) | Set-Content -Encoding ascii -LiteralPath "$work\semantic.cpp"
    $env:SOURCE_ONSIGHT_TEST_CLANGD='1'
  } else { $env:SOURCE_ONSIGHT_TEST_CLANGD=$null }
  $arguments=@('--new-window','--disable-extensions','--disable-workspace-trust','--skip-welcome','--skip-release-notes','--disable-updates','--disable-telemetry',
   "--user-data-dir=""$dir\user""","--extensions-dir=""$dir\extensions""","--extensionDevelopmentPath=""$ExtensionPath""","--extensionTestsPath=""$PSScriptRoot\host.cjs""","""$work""")
  if ($ClangdExtensionPath) { $arguments += "--extensionDevelopmentPath=""$official""" }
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
  $env:SOURCE_ONSIGHT_TEST_CLANGD=$oldClangd
  Remove-Item Env:SOURCE_ONSIGHT_LOG -ErrorAction SilentlyContinue
}
