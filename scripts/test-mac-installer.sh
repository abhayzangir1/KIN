#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/install-mac.sh"
FIXTURE="$(mktemp -d "${TMPDIR:-/tmp}/kin-mac-test-XXXXXX")"
trap 'rm -rf -- "$FIXTURE"' EXIT
APPLICATIONS="$FIXTURE/Test Applications"
NEW_APP="$FIXTURE/image/KIN.app"
DESTINATION="$APPLICATIONS/KIN.app"
mkdir -p "$NEW_APP" "$DESTINATION"
printf 'installed version\n' > "$DESTINATION/version"
printf 'replacement version\n' > "$NEW_APP/version"

ditto() { cp -R "$1" "$2"; }
codesign() {
    [[ "$1 $2 $3 $4" == '--verify --deep --strict -R' &&
       "$5" == 'anchor apple generic and identifier "com.kin.workforce"' &&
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

if REJECT_SIGNATURE=1 install_app_bundle "$NEW_APP" "$APPLICATIONS"; then
    echo 'An invalid bundle signature should stop installation.' >&2
    exit 1
fi
grep -Fx 'installed version' "$DESTINATION/version"

mkdir "$APPLICATIONS/.kin-install.lock"
if install_app_bundle "$NEW_APP" "$APPLICATIONS"; then
    echo 'An active installation lock should block a second installer.' >&2
    exit 1
fi
grep -Fx 'installed version' "$DESTINATION/version"
rmdir "$APPLICATIONS/.kin-install.lock"

if FAIL_REPLACEMENT=1 install_app_bundle "$NEW_APP" "$APPLICATIONS"; then
    echo 'A failed replacement should report an installation error.' >&2
    exit 1
fi
grep -Fx 'installed version' "$DESTINATION/version"
test -z "$(find "$APPLICATIONS" -name '.kin-install*' -print -quit)"

install_app_bundle "$NEW_APP" "$APPLICATIONS"
cmp "$NEW_APP/version" "$DESTINATION/version"
test -z "$(find "$APPLICATIONS" -name '.kin-install*' -print -quit)"

export TMPDIR="$FIXTURE"
unset KIN_ALLOW_UNVERIFIED
BASE='https://github.com/abhayzangir1/KIN/releases/download/v0.1.5'
DMG='KIN_0.1.5_aarch64.dmg'
printf 'fixture image\n' > "$FIXTURE/image.dmg"
printf '%s  %s\n' "$(shasum -a 256 "$FIXTURE/image.dmg" | awk '{print $1}')" "$DMG" > "$FIXTURE/checksums"
curl() {
    local output='' url="${@: -1}"
    while (($#)); do
        if [[ "$1" == -o ]]; then shift; output="$1"; fi
        shift
    done
    case "$url" in
        */releases/latest)
            printf '{"tag_name":"v0.1.5","assets":[{"browser_download_url":"%s/KIN_0.1.4_aarch64.dmg"},{"browser_download_url":"%s/%s"},{"browser_download_url":"%s/SHA256SUMS.txt"}]}\n' "$BASE" "$BASE" "$DMG" "$BASE" ;;
        "$BASE/$DMG") cp "$FIXTURE/image.dmg" "$output" ;;
        "$BASE/SHA256SUMS.txt") cp "$FIXTURE/checksums" "$output" ;;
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
    [[ "$1" == "$(cat "$FIXTURE/mounted")/KIN.app" && -d "$1" && "$2" == /Applications ]] || return 1
    touch "$FIXTURE/deployed"
}
main
test -f "$FIXTURE/deployed"
test -f "$FIXTURE/detached"
test ! -e "$(cat "$FIXTURE/mounted")"
echo 'macOS installer bundle fixture passed.'
