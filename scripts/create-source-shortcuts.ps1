[CmdletBinding()]
param(
    [string]$DesktopDirectory = [Environment]::GetFolderPath('DesktopDirectory'),
    [string]$ProgramsDirectory = [Environment]::GetFolderPath('Programs')
)

$ErrorActionPreference = 'Stop'
$SourceRoot = Split-Path -Parent $PSScriptRoot
$Launcher = Join-Path $SourceRoot 'start.bat'
$Icon = Join-Path $SourceRoot 'src-tauri\icons\icon.ico'
if (-not (Test-Path -LiteralPath $Launcher -PathType Leaf)) {
    throw "Workspace launcher is missing: $Launcher"
}

$Shell = New-Object -ComObject WScript.Shell
foreach ($Directory in @($DesktopDirectory, $ProgramsDirectory)) {
    if ([string]::IsNullOrWhiteSpace($Directory) -or -not (Test-Path -LiteralPath $Directory -PathType Container)) {
        throw "Shortcut directory is unavailable: $Directory"
    }
    $ShortcutPath = Join-Path $Directory 'KIN (Workspace Launcher).lnk'
    $Shortcut = $Shell.CreateShortcut($ShortcutPath)
    $Shortcut.TargetPath = $Launcher
    $Shortcut.WorkingDirectory = $SourceRoot
    $Shortcut.Description = 'Launch KIN from this source checkout'
    if (Test-Path -LiteralPath $Icon -PathType Leaf) {
        $Shortcut.IconLocation = $Icon
    }
    $Shortcut.Save()
    if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) {
        throw "Shortcut was not created: $ShortcutPath"
    }
    Write-Output "Created $ShortcutPath"
}
