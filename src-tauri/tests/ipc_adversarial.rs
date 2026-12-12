use kin_lib::ipc::{
    get_ipc_token, parse_linux_picker_output, parse_macos_pick_folder_output,
    parse_windows_pick_folder_output, start_core_daemon, windows_pick_folder_script,
};
use kin_lib::supervisor::ProcessSupervisor;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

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
fn desktop_credentials_require_the_supervised_daemon_and_expire_on_restart() {
    let temp = TempDirGuard::new("token");
    struct ShutdownOnDrop;
    impl Drop for ShutdownOnDrop {
        fn drop(&mut self) { ProcessSupervisor::shutdown(); }
    }

    let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = occupied.local_addr().unwrap().port();
    std::env::set_var("KIN_PORT", port.to_string());
    std::env::set_var("KIN_DATA_DIR", &temp.path);
    std::env::set_var("KIN_DB_PATH", temp.path.join("kin_storage.sqlite"));
    std::env::set_var("KIN_DEFAULT_REPO_PATH", &temp.path);
    std::env::set_var("KIN_HEADLESS", "true");
    std::env::set_var("KIN_ISOLATE_OLLAMA", "true");
    std::env::set_var("KIN_ISOLATE_GLOBAL_MCP", "true");
    let browser_token_path = temp.path.join("ipc_auth.token");
    let browser_token = "a".repeat(64);
    fs::write(&browser_token_path, &browser_token).unwrap();
    assert!(get_ipc_token().is_err());
    ProcessSupervisor::init().unwrap();
    let _shutdown = ShutdownOnDrop;
    let start = || tauri::async_runtime::block_on(start_core_daemon());
    let error = start().unwrap_err();
    assert!(error.contains("already in use"));
    assert!(get_ipc_token().is_err());
    assert!(!ProcessSupervisor::has_tracked_child());
    drop(occupied);

    let response_status = |token: &str| {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        write!(stream, "GET /api/state HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAuthorization: Bearer {token}\r\n\r\n").unwrap();
        let mut status = String::new();
        BufReader::new(stream).read_line(&mut status).unwrap();
        status.split_ascii_whitespace().nth(1).unwrap().to_string()
    };

    start().unwrap();
    let first = get_ipc_token().unwrap();
    assert_ne!(first, browser_token);
    assert_eq!(response_status(&first), "200");
    assert_eq!(response_status(&browser_token), "200");
    ProcessSupervisor::shutdown();
    assert!(get_ipc_token().is_err());
    start().unwrap();
    let second = get_ipc_token().unwrap();
    assert_ne!(first, second);
    assert_eq!(response_status(&first), "401");
    assert_eq!(response_status(&second), "200");
    assert_eq!(fs::read_to_string(browser_token_path).unwrap().trim(), browser_token);
}
