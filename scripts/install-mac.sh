#!/usr/bin/env bash

source "$(dirname "${BASH_SOURCE[0]}")/lib/release-assets.sh"

# Stage on the destination filesystem so replacing the app is a rename.
install_app_bundle() (
    set -euo pipefail
    source_app="$1"
    applications="$2"
    destination="$applications/KIN.app"
    stage=""
    lock="$applications/.kin-install.lock"
    locked=0
    installed=0

    cleanup_bundle() {
        if [[ -n "$stage" && -d "$stage" ]]; then
            if [[ "$installed" == 0 && -d "$stage/previous.app" ]]; then
                if [[ -e "$destination" || -L "$destination" ]] || ! mv -h "$stage/previous.app" "$destination"; then
                    echo "Previous installation preserved at $stage/previous.app" >&2
                fi
            fi
            if [[ "$installed" == 1 || ! -d "$stage/previous.app" ]]; then
                rm -rf -- "$stage"
            fi
        fi
        if [[ "$locked" == 1 ]]; then rmdir "$lock"; fi
    }
    trap cleanup_bundle EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM

    if [[ ! -d "$source_app" || -L "$source_app" ]]; then
        echo 'The disk image does not contain the expected KIN.app bundle.' >&2
        return 1
    fi
    stage="$(mktemp -d "$applications/.kin-install-XXXXXX")" || return
    ditto "$source_app" "$stage/KIN.app" || return
    codesign --verify --deep --strict -R 'anchor apple generic and identifier "com.kin.workforce"' "$stage/KIN.app" || return
    if command -v syspolicy_check >/dev/null 2>&1; then
        syspolicy_check distribution "$stage/KIN.app" || return
    else
        spctl --assess --type execute "$stage/KIN.app" || return
    fi

    if ! mkdir "$lock"; then
        echo "Could not acquire the KIN installation lock at $lock." >&2
        return 1
    fi
    locked=1
    if [[ -L "$destination" || ( -e "$destination" && ! -d "$destination" ) ]]; then
        echo 'The KIN.app destination is not an application directory.' >&2
        return 1
    fi
    if [[ -d "$destination" ]]; then
        mv -h "$destination" "$stage/previous.app" || return
    fi
    mv -h "$stage/KIN.app" "$destination" || return
    installed=1
)

main() (
    set -euo pipefail
    repo='abhayzangir1/KIN'
    mount_point=''
    expected_hash=''
    temp_dir="$(mktemp -d "${TMPDIR:-/tmp}/kin-mac-installer-XXXXXX")"

    cleanup_image() {
        if [[ -n "$mount_point" && -d "$mount_point" ]]; then
            if ! hdiutil detach -quiet "$mount_point" && ! rmdir "$mount_point"; then
                echo "Could not detach the disk image at $mount_point. The private directory was preserved." >&2
                return
            fi
        fi
        rm -rf -- "$temp_dir"
    }
    trap cleanup_image EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM

    # An Apple Silicon Mac can report x86_64 to a process running under Rosetta.
    if [[ "$(uname -m)" != arm64 && "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" != 1 ]]; then
        echo 'KIN macOS releases require Apple Silicon.' >&2
        return 1
    fi

    echo '[1/4] Fetching latest release from GitHub…'
    load_release_assets "$repo"
    download_url="$(select_asset "KIN_${VERSION}_aarch64.dmg" "kin_${VERSION}_aarch64.dmg")"
    if [[ -z "$download_url" ]]; then
        echo "No matching Apple Silicon DMG in release $TAG_NAME." >&2
        return 1
    fi
    checksum_url="$(select_asset SHA256SUMS.txt)"
    if [[ -z "$checksum_url" && "${KIN_ALLOW_UNVERIFIED:-0}" != 1 ]]; then
        echo "Release $TAG_NAME is missing SHA256SUMS.txt. See the repository Quick Start for source setup." >&2
        return 1
    fi

    dmg="$temp_dir/${download_url##*/}"
    echo "[2/4] Downloading ${download_url##*/}…"
    curl -fsSL --proto '=https' --proto-redir '=https' -o "$dmg" "$download_url"
    echo '[3/4] Checking release integrity…'
    if [[ -n "$checksum_url" ]]; then
        curl -fsSL --proto '=https' --proto-redir '=https' -o "$temp_dir/SHA256SUMS.txt" "$checksum_url"
        if ! expected_hash="$(awk -v f="${download_url##*/}" '
            $2 == f { count++; hash = $1 }
            END {
                if (count > 1 || (count == 1 && (length(hash) != 64 || hash !~ /^[0-9A-Fa-f]+$/))) exit 1
                if (count == 1) print tolower(hash)
            }
        ' "$temp_dir/SHA256SUMS.txt")"; then
            echo 'Release contains an ambiguous or malformed installer checksum.' >&2
            return 1
        fi
    fi
    if [[ -n "$expected_hash" ]]; then
        actual_hash="$(shasum -a 256 "$dmg" | awk '{print $1}')"
        if [[ "$expected_hash" != "$actual_hash" ]]; then
            echo 'SHA-256 verification failed for the macOS disk image.' >&2
            return 1
        fi
    elif [[ "${KIN_ALLOW_UNVERIFIED:-0}" == 1 ]]; then
        echo 'Checksum unavailable. Proceeding via KIN_ALLOW_UNVERIFIED.' >&2
    else
        echo "SHA256SUMS.txt does not contain an entry for ${download_url##*/}." >&2
        return 1
    fi

    echo '[4/4] Verifying and installing KIN.app…'
    mount_point="$temp_dir/mount"
    mkdir "$mount_point"
    hdiutil attach -readonly -nobrowse -mountpoint "$mount_point" "$dmg"
    install_app_bundle "$mount_point/KIN.app" /Applications
    echo 'Installed. Open /Applications/KIN.app to launch.'
)

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
