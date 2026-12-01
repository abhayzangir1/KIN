use kin_lib::ipc::{
    parse_linux_picker_output, parse_macos_pick_folder_output, parse_windows_pick_folder_output,
    resolve_ipc_token_from_candidates, windows_pick_folder_script,
};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static IPC_TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Self {
        let id = IPC_TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "kin_ipc_adv_{}_{}_{}",
            label,
            std::process::id(),
            id
        ));
        let _ = fs::create_dir_all(&path);
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn test_windows_pick_folder_script_uses_add_type_utf8_and_sentinels() {
    let script = windows_pick_folder_script();
    assert!(!script.contains("LoadWithPartialName"), "Deprecated LoadWithPartialName must be removed");
    assert!(script.contains("Add-Type -AssemblyName System.Windows.Forms"));
    assert!(script.contains("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8"));
    assert!(script.contains("__KIN_PICK_OK__"));
    assert!(script.contains("__KIN_PICK_CANCEL__"));
    assert!(script.contains("finally"));
    assert!(script.contains(".Dispose()"));

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        let check = Command::new("powershell.exe")
            .creation_flags(0x08000000)
            .env("KIN_TEST_PS_SCRIPT", script)
            .stdin(Stdio::null())
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$errs = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($env:KIN_TEST_PS_SCRIPT, [ref]$null, [ref]$errs); if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 }",
            ])
            .output()
            .expect("Failed to parse PowerShell script");
        assert!(
            check.status.success(),
            "PowerShell script syntax check failed: {}",
            String::from_utf8_lossy(&check.stderr)
        );
    }
}

#[test]
fn test_parse_windows_pick_folder_output_selected_unicode_cancel_and_errors() {
    // Selected path with spaces
    assert_eq!(
        parse_windows_pick_folder_output(
            true,
            Some(0),
            "__KIN_PICK_OK__C:\\Users\\dev\\My Project\r\n",
            ""
        ),
        Ok(Some("C:\\Users\\dev\\My Project".to_string()))
    );

    // Selected Unicode path
    assert_eq!(
        parse_windows_pick_folder_output(
            true,
            Some(0),
            "__KIN_PICK_OK__C:\\Projects\\日本語\\ワークスペース\r\n",
            ""
        ),
        Ok(Some("C:\\Projects\\日本語\\ワークスペース".to_string()))
    );

    // Explicit user cancel
    assert_eq!(
        parse_windows_pick_folder_output(true, Some(0), "__KIN_PICK_CANCEL__\r\n", ""),
        Ok(None)
    );

    // Empty stdout on exit 0
    assert_eq!(
        parse_windows_pick_folder_output(true, Some(0), "", ""),
        Ok(None)
    );

    // Unexpected warning/non-sentinel stdout on exit 0 must NOT be treated as a selected path
    let unexpected = parse_windows_pick_folder_output(
        true,
        Some(0),
        "WARNING: Something unexpected happened",
        "",
    );
    assert!(unexpected.is_err());

    // PowerShell failure exit code must return Err (distinguished from Cancel)
    let failed = parse_windows_pick_folder_output(
        false,
        Some(1),
        "",
        "Add-Type : Could not load file or assembly",
    );
    assert!(failed.is_err());
    assert!(failed.unwrap_err().contains("Could not load file or assembly"));

    // UTF-8 BOM-prefixed sentinel lines must be handled cleanly
    assert_eq!(
        parse_windows_pick_folder_output(
            true,
            Some(0),
            "\u{FEFF}__KIN_PICK_OK__C:\\proj\r\n",
            ""
        ),
        Ok(Some("C:\\proj".to_string()))
    );
    assert_eq!(
        parse_windows_pick_folder_output(
            true,
            Some(0),
            "\u{FEFF}__KIN_PICK_CANCEL__\r\n",
            ""
        ),
        Ok(None)
    );
    assert_eq!(
        parse_windows_pick_folder_output(true, Some(0), "\u{FEFF}\r\n", ""),
        Ok(None)
    );
}

#[test]
fn test_parse_macos_pick_folder_output_selected_cancel_128_and_errors() {
    assert_eq!(
        parse_macos_pick_folder_output(true, Some(0), "/Users/dev/kin-repo/\n", ""),
        Ok(Some("/Users/dev/kin-repo/".to_string()))
    );
    assert_eq!(
        parse_macos_pick_folder_output(false, Some(1), "", "execution error: User canceled. (-128)"),
        Ok(None)
    );
    let err = parse_macos_pick_folder_output(
        false,
        Some(1),
        "",
        "execution error: Not authorized to send Apple events to System Events. (-1743)",
    );
    assert!(err.is_err());
}

#[test]
fn test_parse_linux_picker_output_selected_cancel_1_and_errors() {
    assert_eq!(
        parse_linux_picker_output("zenity", true, Some(0), "/home/dev/workspace\n", ""),
        Ok(Some("/home/dev/workspace".to_string()))
    );
    assert_eq!(
        parse_linux_picker_output("zenity", false, Some(1), "", ""),
        Ok(None)
    );
    assert_eq!(
        parse_linux_picker_output("kdialog", false, Some(1), "", ""),
        Ok(None)
    );
    let err = parse_linux_picker_output(
        "zenity",
        false,
        Some(255),
        "",
        "Gtk-WARNING **: cannot open display",
    );
    assert!(err.is_err());
    assert!(err.unwrap_err().contains("cannot open display"));
}

#[test]
fn test_resolve_ipc_token_precedence_trimming_and_missing_error() {
    let temp = TempDirGuard::new("token");
    let p_missing = temp.path.join("missing.token");
    let p_empty = temp.path.join("empty.token");
    let p_first = temp.path.join("first.token");
    let p_second = temp.path.join("second.token");

    fs::write(&p_empty, "   \r\n\t  ").unwrap();
    fs::write(&p_first, "  kin_tok_primary_123 \n").unwrap();
    fs::write(&p_second, "kin_tok_secondary_456").unwrap();

    // Skips missing and whitespace-only files, trims winning candidate, respects order
    let resolved = resolve_ipc_token_from_candidates(&[
        p_missing.clone(),
        p_empty.clone(),
        p_first.clone(),
        p_second.clone(),
    ]);
    assert_eq!(resolved, Ok("kin_tok_primary_123".to_string()));

    // Returns error when no non-empty token exists
    let err = resolve_ipc_token_from_candidates(&[p_missing, p_empty]);
    assert!(err.is_err());
}
