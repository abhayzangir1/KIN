#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
FIXTURE="$(mktemp -d)"
trap 'rm -rf -- "$FIXTURE"' EXIT
export FIXTURE HOME="$FIXTURE/home with % spaces"
export REAL_INSTALL="$(command -v install)"
export REAL_MV="$(command -v mv)"
export PATH="$FIXTURE/bin:$PATH"
mkdir -p "$FIXTURE/bin" "$HOME"
mkdir -p "$FIXTURE/scripts/lib"
cp "$SCRIPT_DIR/install.sh" "$FIXTURE/scripts/install.sh"
cp "$SCRIPT_DIR/lib/release-assets.sh" "$FIXTURE/scripts/lib/release-assets.sh"
SCRIPT_DIR="$FIXTURE/scripts"
openssl genpkey -algorithm Ed25519 -out "$FIXTURE/fixture-signing.key"
openssl pkey -in "$FIXTURE/fixture-signing.key" -pubout -out "$SCRIPT_DIR/release-signing.pub"
sign_manifest() {
    openssl pkeyutl -sign -rawin -inkey "$FIXTURE/fixture-signing.key" -in "$FIXTURE/manifest" -out "$FIXTURE/manifest.sig"
}

cat > "$FIXTURE/bin/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
output=''
url=''
while (($#)); do
    case "$1" in
        -H) shift ;;
        -o) shift; output="$1" ;;
        https://*) url="$1" ;;
    esac
    shift
done
case "$url" in
    https://api.github.com/repos/abhayzangir1/KIN/releases/latest) cat "$FIXTURE/release.json" ;;
    https://github.com/abhayzangir1/KIN/releases/download/v0.1.5/SHA256SUMS.txt) cp "$FIXTURE/manifest" "$output" ;;
    https://github.com/abhayzangir1/KIN/releases/download/v0.1.5/SHA256SUMS.txt.sig) cp "$FIXTURE/manifest.sig" "$output" ;;
    https://github.com/abhayzangir1/KIN/releases/download/v0.1.5/KIN_0.1.5_amd64.AppImage)
        touch "$FIXTURE/installer-downloaded"
        cp "$FIXTURE/payload" "$output"
        ;;
    *) printf 'Unexpected fixture URL: %s\n' "$url" >&2; exit 1 ;;
esac
EOF
printf '#!/usr/bin/env bash\nprintf "x86_64\\n"\n' > "$FIXTURE/bin/uname"
cat > "$FIXTURE/bin/install" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${FAIL_STAGING:-0}" == 1 ]]; then
    printf 'interrupted copy' > "${@: -1}"
    exit 1
fi
exec "$REAL_INSTALL" "$@"
EOF
cat > "$FIXTURE/bin/mv" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${FAIL_PUBLISH:-}" == "${@: -1}" ]]; then exit 1; fi
exec "$REAL_MV" "$@"
EOF
chmod +x "$FIXTURE/bin/"*

BASE='https://github.com/abhayzangir1/KIN/releases/download/v0.1.5'
IMAGE='KIN_0.1.5_amd64.AppImage'
printf 'first release contents\n' > "$FIXTURE/payload"
printf '%s  %s\n' "$(sha256sum "$FIXTURE/payload" | awk '{print $1}')" "$IMAGE" > "$FIXTURE/manifest"
sign_manifest
printf '{"tag_name":"v0.1.5","assets":[{"browser_download_url":"%s/KIN_0.1.4_amd64.AppImage"},{"browser_download_url":"%s/%s"},{"browser_download_url":"%s/SHA256SUMS.txt"},{"browser_download_url":"%s/SHA256SUMS.txt.sig"}]}\n' "$BASE" "$BASE" "$IMAGE" "$BASE" "$BASE" > "$FIXTURE/release.json"

unset KIN_ALLOW_UNVERIFIED
EXECUTABLE="$HOME/.local/bin/kin"
LAUNCHER="$HOME/.local/share/applications/kin.desktop"
if FAIL_PUBLISH="$EXECUTABLE" bash "$SCRIPT_DIR/install.sh"; then
    echo 'A failed first install should fail without leaving a launcher.' >&2
    exit 1
fi
test ! -e "$EXECUTABLE"
test ! -e "$LAUNCHER"
test -z "$(find "$HOME" -name '.kin-install-*' -print -quit)"
bash "$SCRIPT_DIR/install.sh"
cmp "$FIXTURE/payload" "$EXECUTABLE"
test -x "$EXECUTABLE"
grep -Fx "Exec=\"${HOME//%/%%}/.local/bin/kin\"" "$LAUNCHER"
cp "$EXECUTABLE" "$FIXTURE/previous"
cp "$LAUNCHER" "$FIXTURE/previous.desktop"

printf 'new release contents\n' > "$FIXTURE/payload"
printf '%s  %s\n' "$(sha256sum "$FIXTURE/payload" | awk '{print $1}')" "$IMAGE" > "$FIXTURE/manifest"
sign_manifest
if FAIL_STAGING=1 bash "$SCRIPT_DIR/install.sh"; then
    echo 'An interrupted copy should fail the installation.' >&2
    exit 1
fi
cmp "$FIXTURE/previous" "$EXECUTABLE"
cmp "$FIXTURE/previous.desktop" "$LAUNCHER"
test -z "$(find "$HOME" -name '.kin-install-*' -print -quit)"

printf '# previous launcher customization\n' >> "$LAUNCHER"
cp "$LAUNCHER" "$FIXTURE/custom.desktop"
if FAIL_PUBLISH="$EXECUTABLE" bash "$SCRIPT_DIR/install.sh"; then
    echo 'An executable publish failure should fail the installation.' >&2
    exit 1
fi
cmp "$FIXTURE/previous" "$EXECUTABLE"
cmp "$FIXTURE/custom.desktop" "$LAUNCHER"
test -z "$(find "$HOME" -name '.kin-install-*' -print -quit)"

(
    exec {LOCK_FD}<"$(dirname -- "$EXECUTABLE")"
    flock -n "$LOCK_FD"
    if bash "$SCRIPT_DIR/install.sh" > "$FIXTURE/error.log" 2>&1; then
        echo 'An overlapping installation should fail without replacing files.' >&2
        exit 1
    fi
    grep -F 'Could not acquire the KIN installation lock' "$FIXTURE/error.log"
    cmp "$FIXTURE/previous" "$EXECUTABLE"
    cmp "$FIXTURE/custom.desktop" "$LAUNCHER"
)

bash "$SCRIPT_DIR/install.sh"
cmp "$FIXTURE/payload" "$EXECUTABLE"

printf '%064d  %s\n' 0 "$IMAGE" > "$FIXTURE/manifest"
sign_manifest
if bash "$SCRIPT_DIR/install.sh" > "$FIXTURE/error.log" 2>&1; then
    echo 'An invalid checksum should fail the installation.' >&2
    exit 1
fi
grep -F 'Checksum mismatch' "$FIXTURE/error.log"
cmp "$FIXTURE/payload" "$EXECUTABLE"
cmp "$FIXTURE/previous.desktop" "$LAUNCHER"

printf '%s  %s.extra\n' "$(sha256sum "$FIXTURE/payload" | awk '{print $1}')" "$IMAGE" > "$FIXTURE/manifest"
rm -- "$FIXTURE/installer-downloaded"
if bash "$SCRIPT_DIR/install.sh" > "$FIXTURE/error.log" 2>&1; then
    echo 'An altered signed manifest should fail the installation.' >&2
    exit 1
fi
grep -F 'Release manifest signature verification failed' "$FIXTURE/error.log"
test ! -e "$FIXTURE/installer-downloaded"

sign_manifest
if KIN_ALLOW_UNVERIFIED=1 bash "$SCRIPT_DIR/install.sh" > "$FIXTURE/error.log" 2>&1; then
    echo 'A checksum for a different filename should fail the installation.' >&2
    exit 1
fi
grep -F "one valid SHA-256 checksum for $IMAGE" "$FIXTURE/error.log"
test ! -e "$FIXTURE/installer-downloaded"
cmp "$FIXTURE/payload" "$EXECUTABLE"

printf '{"tag_name":"v0.1.5","assets":[{"browser_download_url":"%s/%s"},{"browser_download_url":"%s/SHA256SUMS.txt"}]}\n' "$BASE" "$IMAGE" "$BASE" > "$FIXTURE/release.json"
if bash "$SCRIPT_DIR/install.sh" > "$FIXTURE/error.log" 2>&1; then
    echo 'A release without a manifest signature should fail the installation.' >&2
    exit 1
fi
grep -F 'missing SHA256SUMS.txt.sig. No installer was downloaded' "$FIXTURE/error.log"
test ! -e "$FIXTURE/installer-downloaded"

printf '{"tag_name":"v0.1.5","assets":[{"browser_download_url":"%s/%s"}]}\n' "$BASE" "$IMAGE" > "$FIXTURE/release.json"
if KIN_ALLOW_UNVERIFIED=1 bash "$SCRIPT_DIR/install.sh" > "$FIXTURE/error.log" 2>&1; then
    echo 'A release without a manifest should fail the installation.' >&2
    exit 1
fi
grep -F 'missing SHA256SUMS.txt. No installer was downloaded' "$FIXTURE/error.log"
test ! -e "$FIXTURE/installer-downloaded"
cmp "$FIXTURE/payload" "$EXECUTABLE"

printf '{"tag_name":"v0.1.5","assets":[{"browser_download_url":"%s/%s"},{"browser_download_url":"%s/kin_0.1.5_amd64.AppImage"}]}\n' "$BASE" "$IMAGE" "$BASE" > "$FIXTURE/release.json"
if bash "$SCRIPT_DIR/install.sh" > "$FIXTURE/error.log" 2>&1; then
    echo 'Duplicate compatible assets should fail the installation.' >&2
    exit 1
fi
grep -F 'multiple matching assets' "$FIXTURE/error.log"
cmp "$FIXTURE/payload" "$EXECUTABLE"
echo 'Linux installer fixture passed.'
