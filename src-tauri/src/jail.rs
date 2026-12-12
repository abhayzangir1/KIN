// ============================================================================
// KIN NATIVE FILESYSTEM JAIL
// Strict canonical path validation to prevent directory traversal and jailbreaks.
// ============================================================================

use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct JailValidationResult {
    pub is_valid: bool,
    pub canonical_path: Option<String>,
    pub error: Option<String>,
}

#[tauri::command]
pub fn validate_jail_path(jail_root: String, target_path: String) -> JailValidationResult {
    FilesystemJail::validate_path(jail_root, target_path)
}

pub struct FilesystemJail;

impl FilesystemJail {
    fn normalize_sensitive_component(raw: &str) -> String {
        if raw == ".." {
            return "..".to_string();
        }
        let lower = raw.to_lowercase();
        // Strip Windows NTFS Alternate Data Stream suffix (e.g. ".env::$DATA", "vault.key:stream")
        // while preserving a leading Windows drive prefix (e.g. "c:").
        let no_ads = if lower.len() >= 2
            && lower.as_bytes()[0].is_ascii_alphabetic()
            && lower.as_bytes()[1] == b':'
        {
            match lower[2..].split(':').next() {
                Some(rest) => format!("{}{}", &lower[..2], rest),
                None => lower,
            }
        } else {
            lower.split(':').next().unwrap_or(&lower).to_string()
        };
        // Strip Windows trailing dots and spaces (e.g. ".env.", ".env ")
        no_ads.trim_end_matches(&['.', ' '][..]).to_string()
    }

    fn is_sensitive_filename(name: &str) -> bool {
        name == ".env"
            || name.starts_with(".env.")
            || name.ends_with(".env")
            || name == "vault.key"
            || name.starts_with("vault.key.")
            || name == "ipc_auth.token"
            || name.starts_with("kin_storage.sqlite")
            || name.ends_with(".sqlite")
            || name.ends_with(".sqlite3")
            || name.ends_with(".sqlite-wal")
            || name.ends_with(".sqlite-shm")
            || name.ends_with(".pending_restore")
            || name == ".npmrc"
            || name == ".pypirc"
            || name == "id_rsa"
            || name == "id_ed25519"
            || name == "id_ecdsa"
            || name == "id_dsa"
    }

    /// Checks whether a given path matches sensitive file patterns (credentials, keys, sqlite databases, etc.)
    pub fn is_sensitive_pattern<P: AsRef<Path>>(path: P) -> bool {
        let p = path.as_ref();
        let path_str = p.to_string_lossy().replace('\\', "/");

        let segs: Vec<String> = path_str
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".")
            .map(Self::normalize_sensitive_component)
            .collect();

        // 1. Exact or suffix/prefix matches on normalized final component (catches ADS & trailing dots/spaces)
        if let Some(last) = segs.last() {
            if Self::is_sensitive_filename(last) {
                return true;
            }
        }

        // Also check Path::file_name() in case of platform-specific parsing
        if let Some(fname) = p.file_name() {
            let norm_fname = Self::normalize_sensitive_component(&fname.to_string_lossy());
            if Self::is_sensitive_filename(&norm_fname) {
                return true;
            }
        }

        // 2. Segment-based directory protections (including directory endpoints, sensitive directory names, and .kin/worktrees rules)
        for (i, seg) in segs.iter().enumerate() {
            if Self::is_sensitive_filename(seg) {
                return true;
            }
            if seg == ".git" || seg == ".ssh" || seg == ".aws" {
                return true;
            }
            if seg == ".kin" {
                let next_is_worktrees = segs.get(i + 1).map(|s| s.as_str()) == Some("worktrees");
                let has_traversal_after = segs[i + 1..].iter().any(|s| s == "..");
                if !next_is_worktrees || has_traversal_after {
                    return true;
                }
            }
        }

        false
    }

    /// Validates that `target_path` is strictly contained within `jail_root`.
    /// Resolves all symlinks, relative segments (`..`), and normalizes path separators.
    pub fn validate_path<P: AsRef<Path>, Q: AsRef<Path>>(
        jail_root: P,
        target_path: Q,
    ) -> JailValidationResult {
        let root = jail_root.as_ref();
        let target_raw = target_path.as_ref();

        // 1. Immediate rejection of sensitive file patterns
        if Self::is_sensitive_pattern(target_raw) {
            return JailValidationResult {
                is_valid: false,
                canonical_path: None,
                error: Some(format!(
                    "SECURITY JAIL VIOLATION: Access to sensitive file pattern is prohibited: '{:?}'",
                    target_raw
                )),
            };
        }

        // Normalize path separators from Windows backslashes to forward slashes for cross-platform traversal safety
        let target_norm_str = target_raw.to_string_lossy().replace('\\', "/");
        let target = Path::new(&target_norm_str);

        // Detect Windows drive letter paths (e.g. C:/Windows/... or drive-relative C:foo.txt)
        let is_win_drive = target_norm_str.len() >= 2
            && target_norm_str.chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
            && target_norm_str.chars().nth(1) == Some(':');

        // Reject Windows drive-relative paths (e.g. C:foo.txt) on all platforms
        let is_win_drive_relative = is_win_drive && target_norm_str.chars().nth(2) != Some('/');
        if is_win_drive_relative {
            return JailValidationResult {
                is_valid: false,
                canonical_path: None,
                error: Some(format!(
                    "SECURITY JAIL VIOLATION: Windows drive-relative path prohibited: '{:?}'",
                    target_raw
                )),
            };
        }

        if !cfg!(windows) && is_win_drive {
            return JailValidationResult {
                is_valid: false,
                canonical_path: None,
                error: Some(format!(
                    "SECURITY JAIL VIOLATION: Windows drive path prohibited on POSIX: '{:?}'",
                    target_raw
                )),
            };
        }

        // Reject rooted-without-drive paths (e.g. `\Windows\System32` or `/foo` on Windows)
        if target.has_root() && !target.is_absolute() {
            return JailValidationResult {
                is_valid: false,
                canonical_path: None,
                error: Some(format!(
                    "SECURITY JAIL VIOLATION: Rooted path without drive prefix prohibited: '{:?}'",
                    target_raw
                )),
            };
        }

        // 2. Canonicalize the root directory (must exist and be a directory)
        let canonical_root = match root.canonicalize() {
            Ok(p) => p,
            Err(e) => {
                return JailValidationResult {
                    is_valid: false,
                    canonical_path: None,
                    error: Some(format!("Invalid jail root directory '{:?}': {}", root, e)),
                };
            }
        };

        if !canonical_root.is_dir() {
            return JailValidationResult {
                is_valid: false,
                canonical_path: None,
                error: Some(format!(
                    "Invalid jail root '{:?}': path is not a directory",
                    root
                )),
            };
        }

        // 3. Resolve absolute target path relative to jail_root if relative
        let resolved_target = if target.is_absolute() {
            target.to_path_buf()
        } else {
            root.join(target)
        };

        // 4. For existing files/directories, use canonicalize directly.
        // For non-existing targets, walk up to the closest existing ancestor while rejecting dangling symlinks.
        let canonical_target = if resolved_target.exists() {
            match resolved_target.canonicalize() {
                Ok(p) => p,
                Err(e) => {
                    return JailValidationResult {
                        is_valid: false,
                        canonical_path: None,
                        error: Some(format!("Failed to canonicalize target path '{:?}': {}", resolved_target, e)),
                    };
                }
            }
        } else {
            let mut current = resolved_target.clone();
            let mut suffix = PathBuf::new();

            while !current.exists() {
                if let Ok(meta) = std::fs::symlink_metadata(&current) {
                    if meta.file_type().is_symlink() {
                        return JailValidationResult {
                            is_valid: false,
                            canonical_path: None,
                            error: Some(format!(
                                "SECURITY JAIL VIOLATION: Dangling symlink prohibited: '{:?}'",
                                current
                            )),
                        };
                    }
                }
                if let Some(file_name) = current.file_name() {
                    suffix = Path::new(file_name).join(&suffix);
                    if let Some(parent) = current.parent() {
                        current = parent.to_path_buf();
                    } else {
                        break;
                    }
                } else {
                    break;
                }
            }

            match current.canonicalize() {
                Ok(canonical_ancestor) => canonical_ancestor.join(suffix),
                Err(e) => {
                    return JailValidationResult {
                        is_valid: false,
                        canonical_path: None,
                        error: Some(format!("Failed to resolve path ancestor '{:?}': {}", current, e)),
                    };
                }
            }
        };

        // 4. Verify canonical target does not match sensitive file patterns
        if Self::is_sensitive_pattern(&resolved_target) || Self::is_sensitive_pattern(&canonical_target) {
            return JailValidationResult {
                is_valid: false,
                canonical_path: None,
                error: Some(format!(
                    "SECURITY JAIL VIOLATION: Access to sensitive file pattern is prohibited: '{:?}'",
                    canonical_target
                )),
            };
        }

        // 5. Verify that canonical_target starts strictly with canonical_root
        if canonical_target.starts_with(&canonical_root) {
            JailValidationResult {
                is_valid: true,
                canonical_path: Some(canonical_target.to_string_lossy().into_owned()),
                error: None,
            }
        } else {
            JailValidationResult {
                is_valid: false,
                canonical_path: None,
                error: Some(format!(
                    "SECURITY JAIL VIOLATION: Path '{:?}' escapes root '{:?}'",
                    canonical_target, canonical_root
                )),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::fs;

    #[test]
    fn test_sensitive_patterns_denied() {
        let temp_dir = env::temp_dir().join("kin_jail_sensitive_test");
        let _ = fs::create_dir_all(&temp_dir);

        let sensitive_names = vec![
            ".env",
            ".env.local",
            "production.env",
            "vault.key",
            "vault.key.next",
            "vault.key.fixture.tmp",
            "ipc_auth.token",
            "kin_storage.sqlite",
            "kin_storage.sqlite-wal",
            "kin_storage.sqlite-shm",
            "app.sqlite",
            "custom.db.pending_restore",
            ".npmrc",
            "id_rsa",
            "id_ed25519",
        ];

        for name in sensitive_names {
            let res = FilesystemJail::validate_path(&temp_dir, temp_dir.join(name));
            assert!(
                !res.is_valid,
                "Expected '{}' to be blocked by sensitive pattern jail",
                name
            );
            assert!(
                res.error.unwrap().contains("SECURITY JAIL VIOLATION"),
                "Expected SECURITY JAIL VIOLATION error for '{}'",
                name
            );
        }

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_windows_drive_relative_paths_denied() {
        let temp_dir = env::temp_dir().join("kin_jail_drive_rel_test");
        let _ = fs::create_dir_all(&temp_dir);

        for bad in ["C:foo.txt", "D:nested/bar.txt", "c:", "Z:..\\escape.txt"] {
            let res = FilesystemJail::validate_path(&temp_dir, bad);
            assert!(
                !res.is_valid,
                "Expected drive-relative path '{}' to be rejected",
                bad
            );
            assert!(
                res.error
                    .as_deref()
                    .unwrap_or("")
                    .contains("drive-relative"),
                "Expected drive-relative violation message for '{}', got {:?}",
                bad,
                res.error
            );
        }

        let _ = fs::remove_dir_all(&temp_dir);
    }
}

