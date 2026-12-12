#!/usr/bin/env bash
# ==============================================================================
# KIN Linux One-Click Installer
# Downloads and installs the latest KIN desktop application for Linux.
# Usage:
#   bash scripts/install.sh
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/release-assets.sh"

REPO="abhayzangir1/KIN"
INSTALL_DIR="${HOME}/.local/bin"
DESKTOP_DIR="${HOME}/.local/share/applications"
TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kin-installer-XXXXXX")"
STAGED_EXECUTABLE=""
LAUNCHER_STAGE=""
LAUNCHER_REPLACING=0

cleanup() {
    local preserve_launcher_stage=0
    # The executable rename is the commit point. Its staged file is on the same filesystem.
    if [[ "$LAUNCHER_REPLACING" == 1 && -e "$STAGED_EXECUTABLE" ]]; then
        if [[ -e "$LAUNCHER_STAGE/previous.desktop" || -L "$LAUNCHER_STAGE/previous.desktop" ]]; then
            if ! mv -fT -- "$LAUNCHER_STAGE/previous.desktop" "$LAUNCHER"; then
                echo "Previous launcher preserved at $LAUNCHER_STAGE/previous.desktop" >&2
                preserve_launcher_stage=1
            fi
        else
            rm -f -- "$LAUNCHER"
        fi
    fi
    if [[ -n "$STAGED_EXECUTABLE" ]]; then rm -f -- "$STAGED_EXECUTABLE"; fi
    if [[ -n "$LAUNCHER_STAGE" && "$preserve_launcher_stage" == 0 ]]; then
        rm -f -- "$LAUNCHER_STAGE/kin.desktop" "$LAUNCHER_STAGE/previous.desktop"
        rmdir -- "$LAUNCHER_STAGE"
    fi
    rm -rf -- "$TEMP_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo -e "\033[1;36m====================================================\033[0m"
echo -e "\033[1;36m       KIN — Local-First AI Workforce Platform       \033[0m"
echo -e "\033[1;36m                 Linux Installer                    \033[0m"
echo -e "\033[1;36m====================================================\033[0m"
echo ""

case "$(uname -m)" in
    x86_64) APPIMAGE_ARCH=amd64; DEB_ARCH=amd64 ;;
    aarch64|arm64) APPIMAGE_ARCH=aarch64; DEB_ARCH=arm64 ;;
    *) echo "Unsupported Linux architecture: $(uname -m)" >&2; exit 1 ;;
esac

echo "[1/4] Fetching latest release from GitHub..."
load_release_assets "$REPO"

DOWNLOAD_URL="$(select_asset "KIN_${VERSION}_${APPIMAGE_ARCH}.AppImage" "kin_${VERSION}_${APPIMAGE_ARCH}.AppImage")"
if [[ -z "$DOWNLOAD_URL" ]]; then
    DOWNLOAD_URL="$(select_asset "KIN_${VERSION}_${DEB_ARCH}.deb" "kin_${VERSION}_${DEB_ARCH}.deb")"
fi
if [[ -z "$DOWNLOAD_URL" ]]; then
    echo "No compatible Linux release asset found for $TAG_NAME." >&2
    exit 1
fi
FILE_NAME="${DOWNLOAD_URL##*/}"
DEST_FILE="$TEMP_DIR/$FILE_NAME"
CHECKSUM_URL="$(select_asset SHA256SUMS.txt)"
if [[ -z "$CHECKSUM_URL" ]]; then
    echo "Release $TAG_NAME is missing SHA256SUMS.txt. No installer was downloaded. See the repository Quick Start for source setup." >&2
    exit 1
fi
SIGNATURE_URL="$(select_asset SHA256SUMS.txt.sig)"
if [[ -z "$SIGNATURE_URL" ]]; then
    echo "Release $TAG_NAME is missing SHA256SUMS.txt.sig. No installer was downloaded." >&2
    exit 1
fi
if [[ ! -f "$SCRIPT_DIR/release-signing.pub" ]]; then
    echo 'This checkout is missing the trusted release public key. No installer was downloaded.' >&2
    exit 1
fi
if ! command -v openssl >/dev/null 2>&1; then
    echo 'OpenSSL 3 is required to verify Linux release signatures.' >&2
    exit 1
fi

echo -e "\033[1;33m[2/4] Verifying the signed SHA-256 manifest...\033[0m"
curl -fsSL --proto '=https' --proto-redir '=https' -o "${TEMP_DIR}/SHA256SUMS.txt" "${CHECKSUM_URL}"
curl -fsSL --proto '=https' --proto-redir '=https' -o "${TEMP_DIR}/SHA256SUMS.txt.sig" "${SIGNATURE_URL}"
if ! openssl pkeyutl -verify -pubin -inkey "$SCRIPT_DIR/release-signing.pub" -rawin \
        -in "$TEMP_DIR/SHA256SUMS.txt" -sigfile "$TEMP_DIR/SHA256SUMS.txt.sig" >/dev/null; then
    echo 'Release manifest signature verification failed. No installer was downloaded.' >&2
    exit 1
fi
if ! EXPECTED_HASH="$(release_asset_sha256 "${TEMP_DIR}/SHA256SUMS.txt" "$FILE_NAME")"; then
    echo "Release must contain one valid SHA-256 checksum for ${FILE_NAME}." >&2
    exit 1
fi
echo -e "\033[1;33m[3/4] Downloading and verifying ${FILE_NAME}...\033[0m"
curl -fsSL --proto '=https' --proto-redir '=https' -o "${DEST_FILE}" "${DOWNLOAD_URL}"
ACTUAL_HASH="$(sha256sum < "${DEST_FILE}" | awk '{print $1}')"
if [[ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]]; then
    echo -e "\033[1;31mError: Checksum mismatch!\033[0m Expected: ${EXPECTED_HASH}, Computed: ${ACTUAL_HASH}"
    exit 1
fi
echo -e "      SHA-256 Verified: \033[1;32m${ACTUAL_HASH}\033[0m"

echo -e "\033[1;33m[4/4] Installing KIN...\033[0m"
if [[ "${FILE_NAME}" == *.AppImage ]]; then
    EXECUTABLE="$INSTALL_DIR/kin"
    LAUNCHER="$DESKTOP_DIR/kin.desktop"
    if [[ "$EXECUTABLE" =~ [[:cntrl:]] || "$EXECUTABLE" == *=* ]]; then
        echo "The installation path cannot be used in a desktop launcher: $EXECUTABLE" >&2
        exit 1
    fi
    # A Desktop Entry string is decoded before its command-line quoting is interpreted.
    EXEC_FIELD="$(printf '%s' "$EXECUTABLE" | sed -e 's/\\/\\\\\\\\/g' -e 's/["`$]/\\\\&/g' -e 's/%/%%/g')"
    mkdir -p -- "$INSTALL_DIR" "$DESKTOP_DIR"
    exec {INSTALL_LOCK_FD}<"$INSTALL_DIR"
    if ! flock -n "$INSTALL_LOCK_FD"; then
        echo "Could not acquire the KIN installation lock for $INSTALL_DIR." >&2
        exit 1
    fi
    if [[ -d "$EXECUTABLE" || -d "$LAUNCHER" ]]; then
        echo 'The executable or launcher destination is already a directory.' >&2
        exit 1
    fi
    STAGED_EXECUTABLE="$(mktemp "$INSTALL_DIR/.kin-install-XXXXXX")"
    LAUNCHER_STAGE="$(mktemp -d "$DESKTOP_DIR/.kin-install-XXXXXX")"
    install -m 0755 -- "$DEST_FILE" "$STAGED_EXECUTABLE"
    if [[ -e "$LAUNCHER" || -L "$LAUNCHER" ]]; then
        cp -a -- "$LAUNCHER" "$LAUNCHER_STAGE/previous.desktop"
    fi
    cat <<EOF > "$LAUNCHER_STAGE/kin.desktop"
[Desktop Entry]
Name=KIN
Comment=Local-first workspace for AI chats, projects, and agent workflows
Exec="${EXEC_FIELD}"
Terminal=false
Type=Application
Categories=Development;Utility;
EOF
    chmod 0644 -- "$LAUNCHER_STAGE/kin.desktop"
    LAUNCHER_REPLACING=1
    mv -fT -- "$LAUNCHER_STAGE/kin.desktop" "$LAUNCHER"
    mv -fT -- "$STAGED_EXECUTABLE" "$EXECUTABLE"

    echo -e "      Installed executable to: \033[1;32m${INSTALL_DIR}/kin\033[0m"
    echo -e "      Created desktop entry in: \033[1;32m${DESKTOP_DIR}/kin.desktop\033[0m"
elif [[ "${FILE_NAME}" == *.deb ]]; then
    if command -v apt-get >/dev/null 2>&1; then
        PACKAGE_COMMAND=(apt-get install -y "$DEST_FILE")
    else
        PACKAGE_COMMAND=(dpkg -i "$DEST_FILE")
    fi
    if (( EUID == 0 )); then
        "${PACKAGE_COMMAND[@]}"
    elif command -v sudo >/dev/null 2>&1; then
        sudo "${PACKAGE_COMMAND[@]}"
    else
        echo 'Installing the Debian package requires root or sudo.' >&2
        exit 1
    fi
fi

echo ""
echo -e "\033[1;32m====================================================\033[0m"
echo -e "\033[1;32m   Installation successful! Open KIN from the app menu.\033[0m"
echo -e "\033[1;32m====================================================\033[0m"
