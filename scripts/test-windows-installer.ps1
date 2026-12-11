[CmdletBinding()]
param([string]$Scenario, [string]$Fixture)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

if ($Scenario) {
    # These commands shadow the platform boundaries for this child process only.
    $env:TEMP = $Fixture
    $env:TMP = $Fixture
    Remove-Item Env:KIN_ALLOW_UNVERIFIED -ErrorAction SilentlyContinue
    if ($Scenario -in @('missing-manifest-with-override', 'missing-exact-checksum-with-override', 'checksum-mismatch')) { $env:KIN_ALLOW_UNVERIFIED = '1' }
    $tracePath = Join-Path $Fixture 'trace.txt'
    $payloadPath = Join-Path $Fixture 'payload.bin'
    [IO.File]::WriteAllText($payloadPath, 'disposable installer content')
    $hash = (Get-FileHash -LiteralPath $payloadPath -Algorithm SHA256).Hash
    $trustedCertificate = [pscustomobject]@{ RawData = [byte[]](1, 3, 5, 7) }
    $trustedSource = Join-Path $Fixture 'trusted-source'
    New-Item -ItemType Directory -Path (Join-Path $trustedSource 'lib') -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'install.ps1') -Destination $trustedSource
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'lib/windows-release-publisher.ps1') -Destination (Join-Path $trustedSource 'lib')
    if ($Scenario -ne 'missing-publisher-pin') {
        $certificateBytes = [IO.MemoryStream]::new($trustedCertificate.RawData)
        try {
            $pin = if ($Scenario -eq 'invalid-publisher-pin') { 'invalid' } else { (Get-FileHash -InputStream $certificateBytes -Algorithm SHA256).Hash }
        } finally {
            $certificateBytes.Dispose()
        }
        Set-Content -LiteralPath (Join-Path $trustedSource 'release-windows-publisher.sha256') -Value $pin
    }
    $tag = 'v0.1.4'
    $repo = 'abhayzangir1/KIN'
    $base = "https://github.com/$repo/releases/download/$tag"
    $name = if ($Scenario -eq 'lowercase-name') { 'kin_0.1.4_x64-setup.exe' } else { 'KIN_0.1.4_x64-setup.exe' }
    $silent = $Scenario -ne 'interactive'
    $requested = switch ($Scenario) {
        'wrong-release-tag' { 'v0.1.3' }
        'explicit-tag' { $tag }
        'invalid-tag' { 'v0.1.4-beta' }
        default { 'latest' }
    }

    function Invoke-RestMethod($Uri, $TimeoutSec, $Headers) {
        $expected = if ($requested -eq 'latest') { "https://api.github.com/repos/$repo/releases/latest" } else { "https://api.github.com/repos/$repo/releases/tags/$requested" }
        if ($Uri -cne $expected -or $TimeoutSec -ne 30 -or -not $Headers['User-Agent']) { throw 'Unexpected metadata request.' }
        Add-Content -LiteralPath $tracePath -Value 'metadata'
        $installerUrl = if ($Scenario -eq 'wrong-installer-url') { "$base/KIN_0.1.3_x64-setup.exe" } else { "$base/$name" }
        $fixtureAssets = @(@{ name = $name; browser_download_url = $installerUrl })
        if ($Scenario -eq 'duplicate-installers') {
            $fixtureAssets += @{ name = 'kin_0.1.4_x64-setup.exe'; browser_download_url = "$base/kin_0.1.4_x64-setup.exe" }
        }
        if ($Scenario -notin @('missing-manifest', 'missing-manifest-with-override')) {
            $manifestUrl = if ($Scenario -eq 'wrong-manifest-url') { 'https://example.invalid/SHA256SUMS.txt' } else { "$base/SHA256SUMS.txt" }
            $fixtureAssets += @{ name = 'SHA256SUMS.txt'; browser_download_url = $manifestUrl }
        }
        return [pscustomobject]@{ tag_name = $tag; assets = $fixtureAssets }
    }

    function Invoke-WebRequest($Uri, $OutFile, $TimeoutSec, [switch]$UseBasicParsing) {
        if (-not $UseBasicParsing) { throw 'Basic parsing is required for Windows PowerShell.' }
        if ($Uri -ceq "$base/SHA256SUMS.txt" -and $TimeoutSec -eq 30) {
            Add-Content -LiteralPath $tracePath -Value 'manifest'
            $line = switch ($Scenario) {
                'checksum-mismatch' { "$(-join ('0' * 64))  $name" }
                'malformed-checksum' { "not-a-hash  $name" }
                'missing-exact-checksum' { "$hash  $name.backup" }
                'missing-exact-checksum-with-override' { "$hash  $name.backup" }
                'duplicate-checksums' { "$hash  $name"; "$hash  $name" }
                'checksum-extra-field' { "$hash  $name unexpected" }
                default { "$hash  $name" }
            }
            Set-Content -LiteralPath $OutFile -Value $line
        } elseif ($Uri -ceq "$base/$name" -and $TimeoutSec -eq 300) {
            Add-Content -LiteralPath $tracePath -Value 'installer'
            Copy-Item -LiteralPath $payloadPath -Destination $OutFile
        } else {
            throw "Unexpected download request: $Uri"
        }
    }

    function Get-AuthenticodeSignature($LiteralPath) {
        if ((Get-FileHash -LiteralPath $LiteralPath).Hash -cne $hash) { throw 'Wrong payload reached signature validation.' }
        Add-Content -LiteralPath $tracePath -Value 'signature'
        $status = if ($Scenario -eq 'unsigned') { 'NotSigned' } else { 'Valid' }
        $timestamp = if ($Scenario -eq 'missing-timestamp') { $null } else { 'fixture timestamp' }
        $signer = switch ($Scenario) {
            'missing-signing-certificate' { $null }
            'different-publisher' { [pscustomobject]@{ RawData = [byte[]](2, 4, 6, 8) } }
            default { $trustedCertificate }
        }
        return [pscustomobject]@{ Status = $status; TimeStamperCertificate = $timestamp; SignerCertificate = $signer }
    }

    function Start-Process($FilePath, [switch]$Wait, [switch]$PassThru, $ArgumentList, $WindowStyle) {
        $validMode = if ($silent) { $ArgumentList -ceq '/S' -and $WindowStyle -ceq 'Hidden' } else { -not $ArgumentList -and -not $WindowStyle }
        if (-not $Wait -or -not $PassThru -or -not $validMode -or
            (Split-Path -Leaf $FilePath) -cne $name -or (Get-FileHash -LiteralPath $FilePath).Hash -cne $hash) {
            throw 'Unexpected installer launch arguments.'
        }
        Add-Content -LiteralPath $tracePath -Value 'launch'
        $code = if ($Scenario -eq 'setup-failed') { 9 } else { 0 }
        return [pscustomobject]@{ ExitCode = $code }
    }

    & (Join-Path $trustedSource 'install.ps1') -Version $requested -Silent:$silent
    exit $LASTEXITCODE
}

$cases = @(
    @{ Name = 'success'; ExitCode = 0; Message = 'completed successfully'; Trace = 'metadata,manifest,installer,signature,launch' },
    @{ Name = 'interactive'; ExitCode = 0; Message = 'completed successfully'; Trace = 'metadata,manifest,installer,signature,launch' },
    @{ Name = 'lowercase-name'; ExitCode = 0; Message = 'completed successfully'; Trace = 'metadata,manifest,installer,signature,launch' },
    @{ Name = 'explicit-tag'; ExitCode = 0; Message = 'completed successfully'; Trace = 'metadata,manifest,installer,signature,launch' },
    @{ Name = 'invalid-tag'; ExitCode = 1; Message = 'Use latest or a stable release tag'; Trace = '' },
    @{ Name = 'wrong-release-tag'; ExitCode = 1; Message = 'requested stable release tag'; Trace = 'metadata' },
    @{ Name = 'duplicate-installers'; ExitCode = 1; Message = 'Expected one matching Windows'; Trace = 'metadata' },
    @{ Name = 'wrong-installer-url'; ExitCode = 1; Message = 'installer URL does not match'; Trace = 'metadata' },
    @{ Name = 'wrong-manifest-url'; ExitCode = 1; Message = 'checksum URL does not match'; Trace = 'metadata' },
    @{ Name = 'missing-manifest'; ExitCode = 1; Message = 'missing SHA256SUMS.txt'; Trace = 'metadata' },
    @{ Name = 'missing-manifest-with-override'; ExitCode = 1; Message = 'missing SHA256SUMS.txt'; Trace = 'metadata' },
    @{ Name = 'missing-publisher-pin'; ExitCode = 1; Message = 'publisher pin is missing'; Trace = 'metadata' },
    @{ Name = 'invalid-publisher-pin'; ExitCode = 1; Message = 'publisher pin must be a 64-character'; Trace = 'metadata' },
    @{ Name = 'missing-exact-checksum-with-override'; ExitCode = 1; Message = 'not found in SHA256SUMS.txt'; Trace = 'metadata,manifest' },
    @{ Name = 'missing-exact-checksum'; ExitCode = 1; Message = 'not found in SHA256SUMS.txt'; Trace = 'metadata,manifest' },
    @{ Name = 'duplicate-checksums'; ExitCode = 1; Message = 'multiple checksums'; Trace = 'metadata,manifest' },
    @{ Name = 'malformed-checksum'; ExitCode = 1; Message = 'malformed installer checksum'; Trace = 'metadata,manifest' },
    @{ Name = 'checksum-extra-field'; ExitCode = 1; Message = 'malformed installer checksum'; Trace = 'metadata,manifest' },
    @{ Name = 'checksum-mismatch'; ExitCode = 1; Message = 'SHA-256 verification failed'; Trace = 'metadata,manifest,installer' },
    @{ Name = 'unsigned'; ExitCode = 1; Message = 'requires a valid, timestamped Authenticode signature'; Trace = 'metadata,manifest,installer,signature' },
    @{ Name = 'missing-timestamp'; ExitCode = 1; Message = 'requires a valid, timestamped Authenticode signature'; Trace = 'metadata,manifest,installer,signature' },
    @{ Name = 'missing-signing-certificate'; ExitCode = 1; Message = 'has no signing certificate'; Trace = 'metadata,manifest,installer,signature' },
    @{ Name = 'different-publisher'; ExitCode = 1; Message = 'does not match the trusted KIN Windows publisher'; Trace = 'metadata,manifest,installer,signature' },
    @{ Name = 'setup-failed'; ExitCode = 1; Message = 'Windows setup exited with code 9'; Trace = 'metadata,manifest,installer,signature,launch' }
)

$tempRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath.TrimEnd('\')
$testRoot = Join-Path $tempRoot ('kin-windows-installer-test-' + [Guid]::NewGuid().ToString('N'))
$hostExecutable = (Get-Process -Id $PID).Path
New-Item -ItemType Directory -Path $testRoot | Out-Null
try {
    foreach ($case in $cases) {
        $caseDir = Join-Path $testRoot $case.Name
        New-Item -ItemType Directory -Path $caseDir | Out-Null
        $output = & $hostExecutable -NoProfile -NonInteractive -File $PSCommandPath -Scenario $case.Name -Fixture $caseDir
        $status = $LASTEXITCODE
        $trace = (Get-Content -LiteralPath (Join-Path $caseDir 'trace.txt') -ErrorAction SilentlyContinue) -join ','
        if ($status -ne $case.ExitCode -or ($output -join "`n") -notlike "*$($case.Message)*" -or $trace -cne $case.Trace) {
            throw "Fixture '$($case.Name)' failed with exit $status and trace '$trace'.`n$($output -join "`n")"
        }
        if (Get-ChildItem -LiteralPath $caseDir -Directory -Filter 'kin-installer-*') { throw "Fixture '$($case.Name)' left the installer scratch directory." }
        Write-Output "PASS $($case.Name)"
    }
} finally {
    $resolved = (Resolve-Path -LiteralPath $testRoot).ProviderPath
    if ((Split-Path -Parent $resolved) -eq $tempRoot -and (Split-Path -Leaf $resolved) -match '^kin-windows-installer-test-[0-9a-f]{32}$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}

# An expected fixture failure must not become the suite's exit status.
exit 0
