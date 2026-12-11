#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
FIXTURE="$(mktemp -d "${TMPDIR:-/tmp}/kin-mac-test-XXXXXX")"
trap 'rm -rf -- "$FIXTURE"' EXIT
TEAM='KIN0000001'
BOOTSTRAP="$FIXTURE/trusted-source"
mkdir -p "$BOOTSTRAP/lib"
cp "$SCRIPT_DIR/install-mac.sh" "$BOOTSTRAP/"
cp "$SCRIPT_DIR/lib/release-assets.sh" "$BOOTSTRAP/lib/"
printf '%s\n' "$TEAM" > "$BOOTSTRAP/release-macos-team-id"
source "$BOOTSTRAP/install-mac.sh"
APPLICATIONS="$FIXTURE/Test Applications"
NEW_APP="$FIXTURE/image/KIN.app"
DESTINATION="$APPLICATIONS/KIN.app"
mkdir -p "$NEW_APP" "$DESTINATION"
printf 'installed version\n' > "$DESTINATION/version"
printf 'replacement version\n' > "$NEW_APP/version"

ditto() { cp -R "$1" "$2"; }
codesign() {
    [[ "$1 $2 $3 $4" == '--verify --deep --strict -R' &&
       "$5" == 'anchor apple generic and identifier "com.kin.workforce" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "KIN0000001"' &&
       -f "$6/version" && "${REJECT_SIGNATURE:-0}" == 0 ]]
}
syspolicy_check() { [[ "$1" == distribution && -f "$2/version" ]]; }
mv() {
    [[ "$1" == -h ]] || return
    shift
    if [[ "${FAIL_REPLACEMENT:-0}" == 1 && "$1" == */.kin-install-*/KIN.app ]]; then
        return 1
    fi
    command mv "$@"
}

if REJECT_SIGNATURE=1 install_app_bundle "$NEW_APP" "$APPLICATIONS" "$TEAM"; then
    echo 'An invalid bundle signature should stop installation.' >&2
    exit 1
fi
grep -Fx 'installed version' "$DESTINATION/version"

if install_app_bundle "$NEW_APP" "$APPLICATIONS" 'OTHERTEAM1'; then
    echo 'A different Apple Team ID should stop installation.' >&2
    exit 1
fi
grep -Fx 'installed version' "$DESTINATION/version"

mkdir "$APPLICATIONS/.kin-install.lock"
if install_app_bundle "$NEW_APP" "$APPLICATIONS" "$TEAM"; then
    echo 'An active installation lock should block a second installer.' >&2
    exit 1
fi
grep -Fx 'installed version' "$DESTINATION/version"
rmdir "$APPLICATIONS/.kin-install.lock"

if FAIL_REPLACEMENT=1 install_app_bundle "$NEW_APP" "$APPLICATIONS" "$TEAM"; then
    echo 'A failed replacement should report an installation error.' >&2
    exit 1
fi
grep -Fx 'installed version' "$DESTINATION/version"
test -z "$(find "$APPLICATIONS" -name '.kin-install*' -print -quit)"

install_app_bundle "$NEW_APP" "$APPLICATIONS" "$TEAM"
cmp "$NEW_APP/version" "$DESTINATION/version"
test -z "$(find "$APPLICATIONS" -name '.kin-install*' -print -quit)"

export TMPDIR="$FIXTURE"
unset KIN_ALLOW_UNVERIFIED
BASE='https://github.com/abhayzangir1/KIN/releases/download/v0.1.5'
DMG='KIN_0.1.5_aarch64.dmg'
printf 'fixture image\n' > "$FIXTURE/image.dmg"
hash="$(shasum -a 256 "$FIXTURE/image.dmg" | awk '{print $1}')"
printf '%s  %s\n' "$hash" "$DMG" > "$FIXTURE/checksums"
curl() {
    local output='' url="${@: -1}"
    while (($#)); do
        if [[ "$1" == -o ]]; then shift; output="$1"; fi
        shift
    done
    case "$url" in
        */releases/latest)
            printf '{"tag_name":"v0.1.5","assets":[{"browser_download_url":"%s/KIN_0.1.4_aarch64.dmg"},{"browser_download_url":"%s/%s"}' "$BASE" "$BASE" "$DMG"
            if [[ "${MISSING_MANIFEST:-0}" == 0 ]]; then
                printf ',{"browser_download_url":"%s/SHA256SUMS.txt"}' "$BASE"
            fi
            printf ']}\n' ;;
        "$BASE/$DMG")
            printf 'image\n' >> "$FIXTURE/downloads"
            cp "$FIXTURE/image.dmg" "$output" ;;
        "$BASE/SHA256SUMS.txt")
            printf 'manifest\n' >> "$FIXTURE/downloads"
            cp "$FIXTURE/checksums" "$output" ;;
        *) echo "Unexpected fixture URL: $url" >&2; return 1 ;;
    esac
}
uname() { printf 'x86_64\n'; }
sysctl() { [[ "$*" == '-n hw.optional.arm64' ]] && printf '1\n'; }
hdiutil() {
    case "$1" in
        attach)
            [[ "$2 $3 $4" == '-readonly -nobrowse -mountpoint' &&
               "$5" == "$FIXTURE"/kin-mac-installer-*/mount && -d "$5" ]] || return 1
            cmp "$FIXTURE/image.dmg" "$6" || return 1
            mkdir "$5/KIN.app"
            printf '%s\n' "$5" > "$FIXTURE/mounted" ;;
        detach)
            [[ "$2" == '-quiet' && "$3" == "$(cat "$FIXTURE/mounted")" ]] || return 1
            rmdir "$3/KIN.app"
            touch "$FIXTURE/detached" ;;
        *) return 1 ;;
    esac
}
install_app_bundle() {
    [[ "$1" == "$(cat "$FIXTURE/mounted")/KIN.app" && -d "$1" && "$2" == /Applications && "$3" == "$TEAM" ]] || return 1
    touch "$FIXTURE/deployed"
}
main
test "$(paste -sd , "$FIXTURE/downloads")" = manifest,image
test -f "$FIXTURE/deployed"
test -f "$FIXTURE/detached"
test ! -e "$(cat "$FIXTURE/mounted")"

assert_rejected_image() {
    local message="$1" downloads="$2"
    rm -f "$FIXTURE/downloads" "$FIXTURE/mounted" "$FIXTURE/deployed"
    touch "$FIXTURE/downloads"
    if KIN_ALLOW_UNVERIFIED=1 main > "$FIXTURE/error.log" 2>&1; then
        echo "Expected installer rejection: $message" >&2
        return 1
    fi
    grep -F "$message" "$FIXTURE/error.log"
    test "$(paste -sd , "$FIXTURE/downloads")" = "$downloads"
    test ! -e "$FIXTURE/mounted"
    test ! -e "$FIXTURE/deployed"
}

MISSING_MANIFEST=1 assert_rejected_image 'missing SHA256SUMS.txt. No installer was downloaded' ''
rm -f "$BOOTSTRAP/release-macos-team-id"
assert_rejected_image 'trusted macOS Apple Team ID is missing' ''
printf 'invalid\n' > "$BOOTSTRAP/release-macos-team-id"
assert_rejected_image 'trusted macOS Apple Team ID must contain 10' ''
printf '%s\n' "$TEAM" > "$BOOTSTRAP/release-macos-team-id"
printf '%s  %s.backup\n' "$hash" "$DMG" > "$FIXTURE/checksums"
assert_rejected_image "one valid SHA-256 checksum for $DMG" manifest
printf '%s  %s\n%s  %s\n' "$hash" "$DMG" "$hash" "$DMG" > "$FIXTURE/checksums"
assert_rejected_image "one valid SHA-256 checksum for $DMG" manifest
printf '%s  %s extra\n' "$hash" "$DMG" > "$FIXTURE/checksums"
assert_rejected_image "one valid SHA-256 checksum for $DMG" manifest
printf '%064d  %s\n' 0 "$DMG" > "$FIXTURE/checksums"
assert_rejected_image 'SHA-256 verification failed for the macOS disk image' manifest,image

echo 'macOS installer bundle fixture passed.'
