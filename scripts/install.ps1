<#
.SYNOPSIS
    KIN Windows One-Click Installer
.DESCRIPTION
    Downloads and installs the latest KIN desktop application release for Windows from GitHub.
.EXAMPLE
    powershell -File scripts/install.ps1 -Version latest
#>

[CmdletBinding()]
param(
    [switch]$Silent,
    [string]$Version = "latest"
)

$ErrorActionPreference = "Stop"

Write-Host "====================================================" -ForegroundColor Cyan
Write-Host "       KIN — Local-First AI Workforce Platform       " -ForegroundColor Cyan
Write-Host "                Windows Installer                   " -ForegroundColor Cyan
Write-Host "====================================================" -ForegroundColor Cyan
Write-Host ""

$Repo = "abhayzangir1/KIN"
$TempRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path
$TempDir = $null

try {
    if ($Version -ne 'latest' -and $Version -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+$') {
        throw 'Use latest or a stable release tag such as v0.1.4.'
    }
    Write-Host "[1/4] Fetching release metadata from GitHub..." -ForegroundColor Yellow
    $ApiUrl = if ($Version -eq "latest") {
        "https://api.github.com/repos/$Repo/releases/latest"
    } else {
        "https://api.github.com/repos/$Repo/releases/tags/$Version"
    }

    $Release = Invoke-RestMethod -Uri $ApiUrl -TimeoutSec 30 -Headers @{ "User-Agent" = "KIN-Installer-PowerShell" }
    $TagName = [string]$Release.tag_name
    if ($TagName -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+$' -or ($Version -ne 'latest' -and $TagName -cne $Version)) {
        throw 'GitHub did not return the requested stable release tag.'
    }
    Write-Host "      Target Release: $TagName" -ForegroundColor Green

    $ReleaseBase = "https://github.com/$Repo/releases/download/$TagName"
    $InstallerSuffix = "$($TagName.Substring(1))_x64-setup.exe"
    $InstallerNames = @("KIN_$InstallerSuffix", "kin_$InstallerSuffix")
    $InstallerAssets = @($Release.assets | Where-Object { $_.name -cin $InstallerNames })
    if ($InstallerAssets.Count -ne 1) {
        throw "Expected one matching Windows x64 setup executable in release $TagName."
    }
    $InstallerAsset = $InstallerAssets[0]
    $InstallerUrl = "$ReleaseBase/$($InstallerAsset.name)"
    if ($InstallerAsset.browser_download_url -cne $InstallerUrl) {
        throw 'The Windows installer URL does not match the requested GitHub release asset.'
    }

    $ChecksumAssets = @($Release.assets | Where-Object { $_.name -ceq "SHA256SUMS.txt" })
    if ($ChecksumAssets.Count -gt 1) { throw 'Release contains multiple checksum manifests.' }
    $ChecksumAsset = $ChecksumAssets | Select-Object -First 1
    if (-not $ChecksumAsset -and $env:KIN_ALLOW_UNVERIFIED -cne '1') {
        throw "Release $TagName is missing SHA256SUMS.txt. No installer was downloaded. See the repository Quick Start for source setup."
    }
    $ChecksumUrl = "$ReleaseBase/SHA256SUMS.txt"
    if ($ChecksumAsset -and $ChecksumAsset.browser_download_url -cne $ChecksumUrl) {
        throw 'The checksum URL does not match the requested GitHub release asset.'
    }

    $TempDir = Join-Path $TempRoot ("kin-installer-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $TempDir | Out-Null
    $InstallerFile = Join-Path $TempDir $InstallerAsset.name
    Write-Host '[2/4] Checking the release checksum manifest...' -ForegroundColor Yellow
    $ExpectedHash = $null
    if ($ChecksumAsset) {
        $ChecksumFile = Join-Path $TempDir "SHA256SUMS.txt"
        Invoke-WebRequest -Uri $ChecksumUrl -OutFile $ChecksumFile -TimeoutSec 30 -UseBasicParsing

        $ExpectedLines = @(Get-Content -LiteralPath $ChecksumFile | Where-Object { ($_ -split '\s+', 2)[1] -ceq $InstallerAsset.name })
        if ($ExpectedLines.Count -gt 1) { throw 'Release contains multiple checksums for this installer.' }
        if ($ExpectedLines.Count -eq 1) {
            $ExpectedHash = ($ExpectedLines[0] -split '\s+', 2)[0].ToLowerInvariant()
            if ($ExpectedHash -notmatch '^[0-9a-f]{64}$') { throw 'Release contains a malformed installer checksum.' }
        } else {
            if ($env:KIN_ALLOW_UNVERIFIED -cne '1') {
                throw "Checksum entry for '$($InstallerAsset.name)' not found in SHA256SUMS.txt. Set KIN_ALLOW_UNVERIFIED=1 to override."
            }
            Write-Host "      Checksum entry not found in SHA256SUMS.txt. Proceeding via KIN_ALLOW_UNVERIFIED." -ForegroundColor DarkYellow
        }
    } else {
        Write-Host 'No checksum manifest. Proceeding via KIN_ALLOW_UNVERIFIED.' -ForegroundColor DarkYellow
    }

    Write-Host "[3/4] Downloading and verifying $($InstallerAsset.name)..." -ForegroundColor Yellow
    Invoke-WebRequest -Uri $InstallerUrl -OutFile $InstallerFile -TimeoutSec 300 -UseBasicParsing
    if ($ExpectedHash) {
        $ActualHash = (Get-FileHash -LiteralPath $InstallerFile -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($ExpectedHash -cne $ActualHash) {
            throw "SHA-256 verification failed. Expected: $ExpectedHash, computed: $ActualHash."
        }
        Write-Host "      SHA-256 verified: $ActualHash" -ForegroundColor Green
    }

    $Signature = Get-AuthenticodeSignature -LiteralPath $InstallerFile
    if ($Signature.Status -ne 'Valid' -or -not $Signature.TimeStamperCertificate) {
        throw "Installer requires a valid, timestamped Authenticode signature. Observed status: $($Signature.Status)."
    }
    Write-Host "[4/4] Launching KIN installer..." -ForegroundColor Yellow
    $SetupOptions = @{ FilePath = $InstallerFile; Wait = $true; PassThru = $true }
    if ($Silent) { $SetupOptions.ArgumentList = '/S'; $SetupOptions.WindowStyle = 'Hidden' }
    $Setup = Start-Process @SetupOptions
    if ($Setup.ExitCode -ne 0) { throw "Windows setup exited with code $($Setup.ExitCode)." }

    Write-Host ""
    Write-Host "====================================================" -ForegroundColor Green
    Write-Host "  Windows setup completed successfully.             " -ForegroundColor Green
    Write-Host "====================================================" -ForegroundColor Green
}
catch {
    Write-Host ""
    Write-Host "ERROR: Installation failed: $_" -ForegroundColor Red
    exit 1
}
finally {
    if ($TempDir -and (Test-Path -LiteralPath $TempDir -PathType Container)) {
        $Resolved = (Resolve-Path -LiteralPath $TempDir).ProviderPath
        $Parent = (Split-Path -Parent $Resolved).TrimEnd('\', '/')
        $Entry = Get-Item -LiteralPath $Resolved -Force
        if ($Parent -eq $TempRoot.TrimEnd('\', '/') -and $Entry.Name -cmatch '^kin-installer-[0-9a-f]{32}$' -and
            -not ($Entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Remove-Item -LiteralPath $Resolved -Recurse -Force
        }
    }
}
