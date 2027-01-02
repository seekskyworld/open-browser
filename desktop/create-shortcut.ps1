$ErrorActionPreference = 'Stop'
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
$link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desktop 'open-browser.lnk'))
# A minimized console can still flash when Explorer launches node.exe.
# Build the GUI entry point on the target machine so cross-builds stay portable.
$launcher = Join-Path $PSScriptRoot 'open-browser-launcher.exe'
$source = Join-Path $PSScriptRoot 'windows-launcher.cs'
$compiler = @('Framework64', 'Framework') | ForEach-Object {
    Join-Path $env:SystemRoot "Microsoft.NET\$_\v4.0.30319\csc.exe"
} | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1

try {
    if (!$compiler) { throw 'The .NET Framework C# compiler is unavailable.' }
    $icon = Join-Path $PSScriptRoot 'open-browser.ico'
    & $compiler /nologo /noconfig /target:winexe /platform:anycpu /optimize+ /reference:System.dll /reference:System.Windows.Forms.dll "/win32icon:$icon" "/out:$launcher" $source
    if ($LASTEXITCODE -ne 0) { throw "Launcher build failed ($LASTEXITCODE)." }
    $link.TargetPath = $launcher
    $link.Arguments = ''
    $link.WindowStyle = 1
} catch {
    # Keep the original shortcut usable on systems without a compiler or write access.
    Write-Warning "$_ Using the minimized Node shortcut."
    $link.TargetPath = Join-Path $PSScriptRoot 'node\node.exe'
    $link.Arguments = '"' + (Join-Path $PSScriptRoot 'app\service.mjs') + '" --chromium'
    $link.WindowStyle = 7
}
$link.WorkingDirectory = $PSScriptRoot
$link.IconLocation = (Join-Path $PSScriptRoot 'open-browser.ico') + ',0'
$language = if ($env:OPEN_BROWSER_LOCALE) { $env:OPEN_BROWSER_LOCALE } else { (Get-UICulture).Name }
$link.Description = if ($language -match '^zh($|[-_.@])') {
    '与 Agent 一起浏览网页，随时在标签页接管任务'
} else {
    'Browse with agents and take over a task in its tab'
}
$link.Save()
