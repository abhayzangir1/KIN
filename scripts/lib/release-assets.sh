# Shared release asset selection for the Bash installers.

load_release_assets() {
    local repo="$1" release_json
    release_json="$(curl -fsS --proto '=https' -H 'User-Agent: KIN-Installer-Bash' "https://api.github.com/repos/$repo/releases/latest")" || return
    TAG_NAME="$(printf '%s\n' "$release_json" | grep -oE '"tag_name"[[:space:]]*:[[:space:]]*"[^"]*"' | cut -d'"' -f4 || true)"
    if [[ ! "$TAG_NAME" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        echo 'Expected a stable release tag from GitHub.' >&2
        return 1
    fi
    VERSION="${TAG_NAME#v}"
    RELEASE_BASE="https://github.com/$repo/releases/download/$TAG_NAME/"
    DOWNLOAD_URLS="$(printf '%s\n' "$release_json" | grep -oE '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]*"' | cut -d'"' -f4 || true)"
}

select_asset() {
    local match
    match="$(printf '%s\n' "$DOWNLOAD_URLS" | awk -v first="$RELEASE_BASE$1" -v second="$RELEASE_BASE${2:-$1}" '$0 == first || $0 == second')" || return
    if [[ "$match" == *$'\n'* ]]; then
        echo "Release contains multiple matching assets for $1." >&2
        return 1
    fi
    printf '%s' "$match"
}
