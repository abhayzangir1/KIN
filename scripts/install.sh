#!/usr/bin/env bash
# ==============================================================================
# KIN Linux One-Click Installer
# Downloads and installs the latest KIN desktop application for Linux.
# Usage:
#   bash scripts/install.sh
# ==============================================================================

set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/lib/release-assets.sh"

REPO="abhayzangir1/KIN"
INSTALL_DIR="${HOME}/.local/bin"
DESKTOP_DIR="${HOME}/.local/share/applications"
TEMP_DIR="$(mktemp -d /tmp/kin-installer-XXXXXX)"
STAGED_EXECUTABLE=""
STAGED_LAUNCHER=""

cleanup() {
    if [[ -n "$STAGED_EXECUTABLE" ]]; then rm -f -- "$STAGED_EXECUTABLE"; fi
    if [[ -n "$STAGED_LAUNCHER" ]]; then rm -f -- "$STAGED_LAUNCHER"; fi
    rm -rf -- "$TEMP_DIR"
}
trap cleanup EXIT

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
if [[ -z "$CHECKSUM_URL" && "${KIN_ALLOW_UNVERIFIED:-0}" != "1" ]]; then
    echo "Release $TAG_NAME is missing SHA256SUMS.txt. No installer was downloaded. See the repository Quick Start for source setup." >&2
    exit 1
fi

echo -e "\033[1;33m[2/4] Downloading ${FILE_NAME}...\033[0m"
curl -fsSL --proto '=https' --proto-redir '=https' -o "${DEST_FILE}" "${DOWNLOAD_URL}"

if [ -n "${CHECKSUM_URL}" ]; then
    echo -e "\033[1;33m[3/4] Verifying SHA-256 checksum...\033[0m"
    curl -fsSL --proto '=https' --proto-redir '=https' -o "${TEMP_DIR}/SHA256SUMS.txt" "${CHECKSUM_URL}"
    if ! EXPECTED_HASH="$(awk -v f="${FILE_NAME}" '
        $2 == f { count++; hash = $1 }
        END {
            if (count > 1 || (count == 1 && (length(hash) != 64 || hash !~ /^[0-9A-Fa-f]+$/))) exit 1
            if (count == 1) print tolower(hash)
        }
    ' "${TEMP_DIR}/SHA256SUMS.txt")"; then
        echo "Release contains an ambiguous or malformed installer checksum." >&2
        exit 1
    fi
    if [ -n "${EXPECTED_HASH}" ]; then
        ACTUAL_HASH="$(sha256sum "${DEST_FILE}" | awk '{print $1}')"
        if [ "${EXPECTED_HASH}" != "${ACTUAL_HASH}" ]; then
            echo -e "\033[1;31mError: Checksum mismatch!\033[0m Expected: ${EXPECTED_HASH}, Computed: ${ACTUAL_HASH}"
            exit 1
        fi
        echo -e "      SHA-256 Verified: \033[1;32m${ACTUAL_HASH}\033[0m"
    else
        if [ "${KIN_ALLOW_UNVERIFIED:-0}" != "1" ]; then
            echo -e "\033[1;31mError: SHA256SUMS.txt does not contain an entry for ${FILE_NAME}. Refusing unverified install (set KIN_ALLOW_UNVERIFIED=1 to override).\033[0m"
            exit 1
        fi
        echo -e "\033[1;33m[3/4] Skipping missing checksum entry via KIN_ALLOW_UNVERIFIED=1.\033[0m"
    fi
else
    echo -e "\033[1;33m[3/4] Skipping checksum verification via KIN_ALLOW_UNVERIFIED=1.\033[0m"
fi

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
    if [[ -d "$EXECUTABLE" || -d "$LAUNCHER" ]]; then
        echo 'The executable or launcher destination is already a directory.' >&2
        exit 1
    fi
    STAGED_EXECUTABLE="$(mktemp "$INSTALL_DIR/.kin-install-XXXXXX")"
    STAGED_LAUNCHER="$(mktemp "$DESKTOP_DIR/.kin-install-XXXXXX")"
    install -m 0755 -- "$DEST_FILE" "$STAGED_EXECUTABLE"
    cat <<EOF > "$STAGED_LAUNCHER"
[Desktop Entry]
Name=KIN
Comment=Local-first workspace for AI chats, projects, and agent workflows
Exec="${EXEC_FIELD}"
Terminal=false
Type=Application
Categories=Development;Utility;
EOF
    chmod 0644 -- "$STAGED_LAUNCHER"
    mv -fT -- "$STAGED_EXECUTABLE" "$EXECUTABLE"
    mv -fT -- "$STAGED_LAUNCHER" "$LAUNCHER"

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
