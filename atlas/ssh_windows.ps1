$ErrorActionPreference = 'Stop'
# Discovery must never trigger a Python install or store prompt.
$env:PYTHON_MANAGER_AUTOMATIC_INSTALL = 'false'
$env:PYLAUNCHER_ALLOW_INSTALL = $null
$explicit = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PYTHON__'))
$launch = '__LAUNCH__'
$candidates = @()
if ($explicit) {
    $candidates = @($explicit)
} else {
    foreach ($name in 'python.exe', 'py.exe', 'python3.exe') {
        $candidates += @(Get-Command $name -CommandType Application -All -ErrorAction SilentlyContinue |
            ForEach-Object { $_.Source })
    }
    foreach ($base in "$env:LOCALAPPDATA\Programs\Python", $env:ProgramFiles, "$env:SystemDrive\") {
        $candidates += @(Get-ChildItem -Path "$base\Python3*\python.exe" -File -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending | ForEach-Object { $_.FullName })
    }
    foreach ($base in $env:USERPROFILE, $env:ProgramData) {
        foreach ($name in 'miniconda3', 'anaconda3', 'miniforge3') {
            $candidates += "$base\$name\python.exe"
        }
    }
}
foreach ($exe in ($candidates | Select-Object -Unique)) {
    if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { continue }
    if (!$explicit -and $exe -match '\\WindowsApps\\python3?\.exe$') { continue }
    $opts = @('-I', '-B', '-u', '-c')
    if ([IO.Path]::GetFileName($exe) -eq 'py.exe') { $opts = @('-3') + $opts }
    try {
        & $exe @opts 'import sys;sys.exit(0 if sys.version_info >= (3,8) else 1)' 2>$null
        if ($LASTEXITCODE -ne 0) { continue }
    } catch { continue }
    # Inherit the raw SSH pipes. PowerShell's object stream may recode or
    # buffer the framed Python traffic when the parent shell is redirected.
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $exe
    $info.UseShellExecute = $false
    $info.Arguments = ($opts -join ' ') + ' "' + $launch + '"'
    $child = [Diagnostics.Process]::Start($info)
    $child.WaitForExit()
    exit $child.ExitCode
}
[Console]::Error.WriteLine('Atlas requires remote Python 3.8+ on Windows')
exit 3
