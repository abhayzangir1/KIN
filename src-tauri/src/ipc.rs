// ============================================================================
// KIN SECURE LOCAL IPC & TAURI COMMAND HANDLERS
// Authenticated communication and native bridge capabilities.
// ============================================================================

use crate::supervisor::ProcessSupervisor;

#[tauri::command]
pub async fn start_core_daemon() -> Result<(), String> {
    let result = tauri::async_runtime::spawn_blocking(ProcessSupervisor::spawn_core_daemon_if_needed)
        .await
        .map_err(|error| format!("Daemon startup failed: {error}"))?;
    if let Err(error) = &result {
        crate::log_diagnostic(&format!("[KIN WARNING] Daemon startup failed: {error}"));
    }
    result
}

#[tauri::command]
pub fn get_ipc_token() -> Result<String, String> {
    ProcessSupervisor::ready_ipc_token().ok_or_else(|| "The desktop daemon has not completed verification".to_string())
}

pub fn windows_pick_folder_script() -> &'static str {
    "$ErrorActionPreference = 'Stop'; \
     [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
     Add-Type -AssemblyName System.Windows.Forms; \
     $f = $null; \
     $topMost = $null; \
     try { \
         $f = New-Object System.Windows.Forms.FolderBrowserDialog; \
         $f.Description = 'Select Project or Repository Folder'; \
         $f.ShowNewFolderButton = $true; \
         $topMost = New-Object System.Windows.Forms.Form; \
         $topMost.TopMost = $true; \
         $res = $f.ShowDialog($topMost); \
         if ($res -eq [System.Windows.Forms.DialogResult]::OK) { \
             [Console]::Out.WriteLine('__KIN_PICK_OK__' + $f.SelectedPath); \
         } else { \
             [Console]::Out.WriteLine('__KIN_PICK_CANCEL__'); \
         } \
     } finally { \
         if ($null -ne $f) { $f.Dispose(); } \
         if ($null -ne $topMost) { $topMost.Dispose(); } \
     }"
}

pub fn parse_windows_pick_folder_output(
    success: bool,
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
) -> Result<Option<String>, String> {
    if !success {
        return Err(format!(
            "Windows folder picker failed (exit {:?}): {}",
            exit_code,
            stderr.trim()
        ));
    }

    for line in stdout.lines() {
        let trimmed_line = line.trim().trim_start_matches('\u{FEFF}').trim();
        if let Some(rest) = trimmed_line.strip_prefix("__KIN_PICK_OK__") {
            let path = rest.trim();
            if !path.is_empty() {
                return Ok(Some(path.to_string()));
            }
            return Ok(None);
        }
        if trimmed_line == "__KIN_PICK_CANCEL__" {
            return Ok(None);
        }
    }

    let trimmed_stdout = stdout.trim().trim_start_matches('\u{FEFF}').trim();
    if trimmed_stdout.is_empty() {
        Ok(None)
    } else {
        Err(format!(
            "Unexpected output from Windows folder picker: {}",
            trimmed_stdout
        ))
    }
}

pub fn parse_macos_pick_folder_output(
    success: bool,
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
) -> Result<Option<String>, String> {
    if success {
        let trimmed = stdout.trim();
        if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_string()));
        }
        return Ok(None);
    }

    if stderr.contains("User canceled") || stderr.contains("(-128)") {
        return Ok(None);
    }

    Err(format!(
        "macOS folder picker failed (exit {:?}): {}",
        exit_code,
        stderr.trim()
    ))
}

pub fn parse_linux_picker_output(
    tool: &str,
    success: bool,
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
) -> Result<Option<String>, String> {
    if exit_code == Some(1) {
        return Ok(None);
    }

    if success {
        let trimmed = stdout.trim();
        if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_string()));
        }
        return Ok(None);
    }

    Err(format!(
        "{} folder picker failed (exit {:?}): {}",
        tool,
        exit_code,
        stderr.trim()
    ))
}

#[tauri::command]
pub fn pick_folder() -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        let output = Command::new("powershell.exe")
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-STA",
                "-Command",
                windows_pick_folder_script(),
            ])
            .output()
            .map_err(|e| format!("Failed to launch Windows folder picker: {}", e))?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        parse_windows_pick_folder_output(
            output.status.success(),
            output.status.code(),
            &stdout,
            &stderr,
        )
    }
    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        let output = Command::new("osascript")
            .args(["-e", "POSIX path of (choose folder with prompt \"Select Project Folder\")"])
            .output()
            .map_err(|e| format!("Failed to launch macOS folder picker: {}", e))?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        parse_macos_pick_folder_output(
            output.status.success(),
            output.status.code(),
            &stdout,
            &stderr,
        )
    }
    #[cfg(target_os = "linux")]
    {
        use std::process::Command;
        let mut errors: Vec<String> = Vec::new();

        match Command::new("zenity")
            .args(["--file-selection", "--directory", "--title=Select Project Folder"])
            .output()
        {
            Ok(output) => {
                let stdout = String::from_utf8_lossy(&output.stdout);
                let stderr = String::from_utf8_lossy(&output.stderr);
                match parse_linux_picker_output(
                    "zenity",
                    output.status.success(),
                    output.status.code(),
                    &stdout,
                    &stderr,
                ) {
                    Ok(res) => return Ok(res),
                    Err(e) => errors.push(e),
                }
            }
            Err(e) => errors.push(format!("zenity spawn failed: {}", e)),
        }

        match Command::new("kdialog")
            .args(["--getexistingdirectory", "."])
            .output()
        {
            Ok(output) => {
                let stdout = String::from_utf8_lossy(&output.stdout);
                let stderr = String::from_utf8_lossy(&output.stderr);
                match parse_linux_picker_output(
                    "kdialog",
                    output.status.success(),
                    output.status.code(),
                    &stdout,
                    &stderr,
                ) {
                    Ok(res) => return Ok(res),
                    Err(e) => errors.push(e),
                }
            }
            Err(e) => errors.push(format!("kdialog spawn failed: {}", e)),
        }

        Err(format!("Linux folder picker unavailable: {}", errors.join("; ")))
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        Ok(None)
    }
}

#[tauri::command]
pub fn minimize_window(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn toggle_maximize_window(window: tauri::Window) -> Result<(), String> {
    if window.is_maximized().map_err(|e| e.to_string())? {
        window.unmaximize().map_err(|e| e.to_string())
    } else {
        window.maximize().map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn close_window(window: tauri::Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn is_window_maximized(window: tauri::Window) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}
