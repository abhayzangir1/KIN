function Get-KinReleaseCertificateSha256($Certificate) {
    if (-not $Certificate -or -not $Certificate.RawData) {
        throw 'The Windows release signature has no signing certificate.'
    }
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try {
        return [BitConverter]::ToString($sha256.ComputeHash($Certificate.RawData)).Replace('-', '')
    } finally {
        $sha256.Dispose()
    }
}

function Read-KinWindowsPublisherPin([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw 'The trusted Windows publisher pin is missing from this checkout.'
    }
    $pin = ([string](Get-Content -LiteralPath $Path -Raw)).Trim()
    if ($pin -cnotmatch '^[A-F0-9]{64}$') {
        throw 'The trusted Windows publisher pin must be a 64-character uppercase SHA-256 fingerprint.'
    }
    return $pin
}
