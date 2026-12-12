// ============================================================================
// KIN NATIVE PROCESS SUPERVISOR
// Enforces Job Objects on Windows and process groups on Unix.
// Prevents zombie/orphaned child processes upon app exit or crash.
// ============================================================================

use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

fn find_sidecar(exe_dir: Option<&Path>, dev_dir: Option<&Path>, names: &[&str]) -> Option<PathBuf> {
    let mut search_dirs = Vec::new();
    if let Some(dir) = exe_dir {
        search_dirs.push(dir.to_path_buf());
        search_dirs.push(dir.join("binaries"));
        #[cfg(target_os = "macos")]
        search_dirs.push(dir.join("../Resources"));
    }
    if let Some(dir) = dev_dir {
        search_dirs.push(dir.join("src-tauri").join("binaries"));
        search_dirs.push(dir.join("binaries"));
        search_dirs.push(dir.to_path_buf());
    }
    search_dirs.into_iter().find_map(|dir| {
        names.iter().map(|name| dir.join(name)).find(|candidate| candidate.is_file())
    })
}

#[cfg(test)]
mod sidecar_resolution_tests {
    use super::find_sidecar;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn cwd_candidates_are_considered_only_for_development() {
        let temp = std::env::temp_dir().canonicalize().expect("temporary directory");
        let root = temp.join(format!(
            "kin-sidecar-resolution-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let packaged = root.join("packaged");
        let work = root.join("working-directory");
        fs::create_dir_all(&packaged).expect("package fixture directory");
        fs::create_dir_all(&work).expect("working directory fixture");
        let default_name = "sidecar-fixture";
        let working_copy = work.join(default_name);
        let packaged_copy = packaged.join(default_name);
        fs::write(&working_copy, b"source fixture").expect("source fixture");
        let packaged_missing = find_sidecar(Some(&packaged), None, &[default_name]);
        let dev_match = find_sidecar(Some(&packaged), Some(&work), &[default_name]);
        fs::write(&packaged_copy, b"package fixture").expect("package fixture");
        let packaged_match = find_sidecar(Some(&packaged), Some(&work), &[default_name]);
        let cleanup = root.canonicalize().expect("fixture root");
        assert_eq!(cleanup.parent(), Some(temp.as_path()));
        fs::remove_dir_all(cleanup).expect("remove fixture");

        assert_eq!(packaged_missing, None);
        assert_eq!(dev_match, Some(working_copy));
        assert_eq!(packaged_match, Some(packaged_copy));
    }
}

#[cfg(windows)]
mod windows_impl {
    use std::os::windows::io::RawHandle;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
        JobObjectExtendedLimitInformation, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct WinJobSupervisor {
        job_handle: HANDLE,
    }

    // Safety: Windows Job Object HANDLEs are thread-safe process handles.
    unsafe impl Send for WinJobSupervisor {}
    unsafe impl Sync for WinJobSupervisor {}

    impl WinJobSupervisor {
        pub fn new() -> Result<Self, String> {
            unsafe {
                let job_handle = CreateJobObjectW(None, None)
                    .map_err(|e| format!("Failed to create Windows Job Object: {:?}", e))?;

                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

                let res = SetInformationJobObject(
                    job_handle,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );

                if let Err(e) = res {
                    let _ = CloseHandle(job_handle);
                    return Err(format!("Failed to set JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: {:?}", e));
                }

                Ok(Self { job_handle })
            }
        }

        pub fn assign_process(&self, process_handle: RawHandle) -> Result<(), String> {
            unsafe {
                let handle = HANDLE(process_handle as _);
                match AssignProcessToJobObject(self.job_handle, handle) {
                    Ok(()) => {
                        crate::log_diagnostic("[KIN SUPERVISOR] Process successfully assigned to Windows Job Object.");
                        Ok(())
                    }
                    Err(e) => {
                        let err_msg = format!("Failed to assign process to Job Object: {:?}", e);
                        crate::log_diagnostic(&format!("[KIN SUPERVISOR ERROR] {}", err_msg));
                        Err(err_msg)
                    }
                }
            }
        }
    }

    impl Drop for WinJobSupervisor {
        fn drop(&mut self) {
            unsafe {
                if !self.job_handle.is_invalid() {
                    let _ = CloseHandle(self.job_handle);
                }
            }
        }
    }
}

#[cfg(unix)]
pub mod unix_impl {
    use std::sync::atomic::{AtomicI32, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;

    // Up to 64 tracked process groups for lock-free async-signal-safe fallback in signal handlers
    const MAX_ATOMIC_PGIDS: usize = 64;
    static ATOMIC_PGIDS: [AtomicI32; MAX_ATOMIC_PGIDS] = {
        const INIT: AtomicI32 = AtomicI32::new(0);
        [INIT; MAX_ATOMIC_PGIDS]
    };

    fn get_child_pgids() -> &'static Mutex<Vec<i32>> {
        static CHILD_PGIDS: OnceLock<Mutex<Vec<i32>>> = OnceLock::new();
        CHILD_PGIDS.get_or_init(|| Mutex::new(Vec::new()))
    }

    static HANDLERS_INSTALLED: OnceLock<()> = OnceLock::new();

    extern "C" fn handle_termination_signal(sig: libc::c_int) {
        UnixProcessSupervisor::cleanup_signal_safe();
        unsafe {
            libc::signal(sig, libc::SIG_DFL);
            libc::raise(sig);
        }
    }

    extern "C" fn handle_process_exit() {
        UnixProcessSupervisor::cleanup();
    }

    fn install_signal_handlers_once() {
        HANDLERS_INSTALLED.get_or_init(|| {
            unsafe {
                libc::signal(libc::SIGINT, handle_termination_signal as _);
                libc::signal(libc::SIGTERM, handle_termination_signal as _);
                libc::signal(libc::SIGHUP, handle_termination_signal as _);
                libc::atexit(handle_process_exit);
            }
        });
    }

    pub struct UnixProcessSupervisor;

    impl UnixProcessSupervisor {
        pub fn new() -> Self {
            install_signal_handlers_once();
            Self
        }

        pub fn register_child_pgid(pgid: i32) {
            if pgid <= 1 {
                return;
            }
            install_signal_handlers_once();

            // 1. Primary thread-safe tracking via Mutex<Vec<i32>>
            let mut lock = get_child_pgids().lock().unwrap_or_else(|p| p.into_inner());
            if !lock.contains(&pgid) {
                lock.push(pgid);
            }

            // 2. Lockless atomic mirror for signal handlers
            for slot in &ATOMIC_PGIDS {
                let current = slot.load(Ordering::Relaxed);
                if current == pgid {
                    break;
                }
                if current == 0 {
                    if slot.compare_exchange(0, pgid, Ordering::SeqCst, Ordering::Relaxed).is_ok() {
                        break;
                    }
                }
            }
        }

        /// Comprehensive two-phase cleanup: SIGTERM, brief grace delay, then SIGKILL.
        /// Invoked on Drop, upon process exit (atexit), or explicitly.
        pub fn cleanup() {
            let pgids: Vec<i32> = {
                let mut lock = get_child_pgids().lock().unwrap_or_else(|p| p.into_inner());
                lock.drain(..).filter(|&p| p > 1).collect()
            };

            if pgids.is_empty() {
                for slot in &ATOMIC_PGIDS {
                    slot.store(0, Ordering::SeqCst);
                }
                return;
            }

            // Phase 1: Graceful termination via SIGTERM
            for &pgid in &pgids {
                unsafe {
                    libc::kill(-pgid, libc::SIGTERM);
                }
            }

            // Grace period for graceful shutdown
            std::thread::sleep(Duration::from_millis(200));

            // Phase 2: Unconditional kill via SIGKILL to eliminate any lingering orphans
            for &pgid in &pgids {
                unsafe {
                    libc::kill(-pgid, libc::SIGKILL);
                }
            }

            for slot in &ATOMIC_PGIDS {
                slot.store(0, Ordering::SeqCst);
            }
        }

        /// Clean up any lingering process groups without unconditionally sleeping
        /// 200ms when the tracked child group has already exited cleanly.
        pub fn cleanup_remaining_if_any() {
            let pgids: Vec<i32> = {
                let mut lock = get_child_pgids().lock().unwrap_or_else(|p| p.into_inner());
                lock.drain(..).filter(|&p| p > 1).collect()
            };

            for slot in &ATOMIC_PGIDS {
                slot.store(0, Ordering::SeqCst);
            }

            let alive_pgids: Vec<i32> = pgids
                .into_iter()
                .filter(|&pgid| unsafe {
                    if libc::kill(-pgid, 0) == 0 {
                        true
                    } else {
                        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
                    }
                })
                .collect();

            if alive_pgids.is_empty() {
                return;
            }

            for &pgid in &alive_pgids {
                unsafe {
                    libc::kill(-pgid, libc::SIGTERM);
                }
            }

            std::thread::sleep(Duration::from_millis(200));

            for &pgid in &alive_pgids {
                unsafe {
                    libc::kill(-pgid, libc::SIGKILL);
                }
            }
        }

        /// Signal-safe cleanup invoked directly from signal handlers
        pub fn cleanup_signal_safe() {
            // Async-signal-safe: Only atomic operations and libc::kill.
            // No mutex locking, no thread::sleep, no heap allocations.
            for slot in &ATOMIC_PGIDS {
                let pgid = slot.swap(0, Ordering::SeqCst);
                if pgid > 1 {
                    unsafe {
                        libc::kill(-pgid, libc::SIGKILL);
                    }
                }
            }
        }
    }

    impl Drop for UnixProcessSupervisor {
        fn drop(&mut self) {
            Self::cleanup();
        }
    }
}

pub struct ProcessSupervisor {
    #[cfg(windows)]
    win_job: Option<windows_impl::WinJobSupervisor>,
    #[cfg(unix)]
    unix_sup: Option<unix_impl::UnixProcessSupervisor>,
}

impl Drop for ProcessSupervisor {
    fn drop(&mut self) {
        #[cfg(unix)]
        unix_impl::UnixProcessSupervisor::cleanup();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShutdownOutcome {
    NoChild,
    AlreadyExited,
    GracefulExit,
    ForcedKill,
}

const GRACEFUL_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(5000);
const SHUTDOWN_POLL_INTERVAL: Duration = Duration::from_millis(50);
const HEALTH_CONNECT_TIMEOUT: Duration = Duration::from_millis(300);
const HEALTH_IO_TIMEOUT: Duration = Duration::from_millis(800);
const HEALTH_TOTAL_TIMEOUT: Duration = Duration::from_millis(1400);
const MAX_HEALTH_RESPONSE_BYTES: usize = 64 * 1024;

static GLOBAL_SUPERVISOR: OnceLock<Mutex<Option<ProcessSupervisor>>> = OnceLock::new();
static TRACKED_CHILD: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
static READY_IPC_TOKEN: Mutex<Option<String>> = Mutex::new(None);
static STARTUP_MUTEX: Mutex<()> = Mutex::new(());
static SHUTDOWN_MUTEX: OnceLock<Mutex<()>> = OnceLock::new();
static SUPERVISOR_EPOCH: AtomicU64 = AtomicU64::new(0);

fn get_supervisor() -> &'static Mutex<Option<ProcessSupervisor>> {
    GLOBAL_SUPERVISOR.get_or_init(|| Mutex::new(None))
}

fn get_tracked_child() -> &'static Mutex<Option<Child>> {
    TRACKED_CHILD.get_or_init(|| Mutex::new(None))
}

fn get_shutdown_mutex() -> &'static Mutex<()> {
    SHUTDOWN_MUTEX.get_or_init(|| Mutex::new(()))
}

fn configure_desktop_session(command: &mut Command) -> Result<(String, String), String> {
    let mut secret = [0u8; 64];
    getrandom::fill(&mut secret).map_err(|_| "Failed to generate desktop launch credentials".to_string())?;
    let token: String = secret[..32].iter().map(|byte| format!("{byte:02x}")).collect();
    let instance: String = secret[32..].iter().map(|byte| format!("{byte:02x}")).collect();
    command.env("KIN_INTERNAL_DESKTOP_TOKEN", &token);
    command.env("KIN_INTERNAL_DESKTOP_INSTANCE", &instance);
    Ok((token, instance))
}

impl ProcessSupervisor {
    pub fn init() -> Result<(), String> {
        let mut lock = get_supervisor()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if lock.is_some() {
            return Ok(());
        }

        let supervisor = Self {
            #[cfg(windows)]
            win_job: Some(windows_impl::WinJobSupervisor::new()?),
            #[cfg(unix)]
            unix_sup: Some(unix_impl::UnixProcessSupervisor::new()),
        };

        *lock = Some(supervisor);
        Ok(())
    }

    pub fn track_child(child: Child) {
        // Strict global lock order: SHUTDOWN_MUTEX -> TRACKED_CHILD.
        let _shutdown_guard = get_shutdown_mutex().lock().unwrap_or_else(|p| p.into_inner());
        *READY_IPC_TOKEN.lock().unwrap_or_else(|p| p.into_inner()) = None;
        let previous = {
            let mut guard = get_tracked_child().lock().unwrap_or_else(|p| p.into_inner());
            guard.replace(child)
        };
        if let Some(mut old_child) = previous {
            crate::log_diagnostic(
                "[KIN SUPERVISOR] Replacing previously tracked child process; terminating previous handle.",
            );
            let _ = Self::terminate_child_gracefully(&mut old_child, Duration::from_millis(500));
        }
    }

    pub fn has_tracked_child() -> bool {
        let guard = get_tracked_child().lock().unwrap_or_else(|p| p.into_inner());
        guard.is_some()
    }

    pub fn terminate_child_gracefully(child: &mut Child, timeout: Duration) -> ShutdownOutcome {
        match child.try_wait() {
            Ok(Some(status)) => {
                drop(child.stdin.take());
                crate::log_diagnostic(&format!(
                    "[KIN SUPERVISOR] Tracked daemon had already exited with status: {:?}",
                    status
                ));
                return ShutdownOutcome::AlreadyExited;
            }
            Ok(None) => {}
            Err(e) => {
                crate::log_diagnostic(&format!(
                    "[KIN SUPERVISOR WARNING] try_wait before stdin EOF failed: {}",
                    e
                ));
            }
        }

        // Closing stdin pipe signals core/src/start_daemon.ts to trigger CoreServer.stop()
        drop(child.stdin.take());

        let deadline = Instant::now() + timeout;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    crate::log_diagnostic(&format!(
                        "[KIN SUPERVISOR] Daemon exited gracefully after stdin EOF with status: {:?}",
                        status
                    ));
                    return ShutdownOutcome::GracefulExit;
                }
                Ok(None) => {
                    let now = Instant::now();
                    if now >= deadline {
                        break;
                    }
                    let remaining = deadline.saturating_duration_since(now);
                    std::thread::sleep(SHUTDOWN_POLL_INTERVAL.min(remaining));
                }
                Err(e) => {
                    crate::log_diagnostic(&format!(
                        "[KIN SUPERVISOR WARNING] try_wait during graceful shutdown failed: {}",
                        e
                    ));
                    break;
                }
            }
        }

        crate::log_diagnostic(&format!(
            "[KIN SUPERVISOR WARNING] Daemon did not exit within {:?} after stdin EOF; forcing kill.",
            timeout
        ));
        let _ = child.kill();
        let _ = child.wait();
        ShutdownOutcome::ForcedKill
    }

    pub fn shutdown() {
        let _ = Self::shutdown_with_timeout(GRACEFUL_SHUTDOWN_TIMEOUT);
    }

    pub fn shutdown_with_timeout(timeout: Duration) -> ShutdownOutcome {
        crate::log_diagnostic("[KIN SUPERVISOR] ProcessSupervisor shutdown invoked.");
        SUPERVISOR_EPOCH.fetch_add(1, Ordering::SeqCst);

        // Strict lock order: SHUTDOWN_MUTEX -> TRACKED_CHILD.
        // Serializes concurrent callers so a second caller cannot exit app(0) before the
        // first caller finishes waiting for graceful daemon teardown / WAL checkpoint.
        let _shutdown_guard = get_shutdown_mutex().lock().unwrap_or_else(|p| p.into_inner());
        *READY_IPC_TOKEN.lock().unwrap_or_else(|p| p.into_inner()) = None;

        let maybe_child = {
            let mut guard = get_tracked_child().lock().unwrap_or_else(|p| p.into_inner());
            guard.take()
        };

        if let Some(mut child) = maybe_child {
            let outcome = Self::terminate_child_gracefully(&mut child, timeout);
            #[cfg(unix)]
            {
                if outcome == ShutdownOutcome::ForcedKill {
                    unix_impl::UnixProcessSupervisor::cleanup();
                } else {
                    unix_impl::UnixProcessSupervisor::cleanup_remaining_if_any();
                }
            }
            return outcome;
        }

        #[cfg(unix)]
        unix_impl::UnixProcessSupervisor::cleanup_remaining_if_any();

        ShutdownOutcome::NoChild
    }

    #[cfg(windows)]
    pub fn assign_raw_handle(process_handle: std::os::windows::io::RawHandle) -> Result<(), String> {
        let lock = get_supervisor().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(ref supervisor) = *lock {
            if let Some(ref job) = supervisor.win_job {
                return job.assign_process(process_handle);
            }
        }
        let err = "Process supervisor not initialized".to_string();
        crate::log_diagnostic(&format!("[KIN SUPERVISOR ERROR] {}", err));
        Err(err)
    }

    #[cfg(not(windows))]
    pub fn assign_raw_handle(pid: i32) -> Result<(), String> {
        #[cfg(unix)]
        unix_impl::UnixProcessSupervisor::register_child_pgid(pid);
        let _ = pid;
        Ok(())
    }

    pub fn is_daemon_active(port: u16) -> bool {
        Self::probe_health_endpoint(port, None)
    }

    fn probe_health_endpoint(port: u16, expected_instance: Option<&str>) -> bool {
        if port == 0 {
            return false;
        }
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let mut stream = match TcpStream::connect_timeout(&addr, HEALTH_CONNECT_TIMEOUT) {
            Ok(s) => s,
            Err(_) => return false,
        };

        let _ = stream.set_read_timeout(Some(HEALTH_IO_TIMEOUT));
        let _ = stream.set_write_timeout(Some(HEALTH_IO_TIMEOUT));

        let request = format!(
            "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nAccept: application/json\r\n\r\n",
            port
        );
        if stream.write_all(request.as_bytes()).is_err() || stream.flush().is_err() {
            return false;
        }

        let deadline = Instant::now() + HEALTH_TOTAL_TIMEOUT;
        let mut buf: Vec<u8> = Vec::with_capacity(2048);
        let mut tmp = [0u8; 2048];
        let mut header_end: Option<(usize, usize)> = None;

        while header_end.is_none() {
            if Instant::now() >= deadline || buf.len() >= MAX_HEALTH_RESPONSE_BYTES {
                return false;
            }
            match stream.read(&mut tmp) {
                Ok(0) => return false,
                Ok(n) => {
                    let allowed = MAX_HEALTH_RESPONSE_BYTES.saturating_sub(buf.len());
                    if n > allowed {
                        return false;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    header_end = find_header_end(&buf);
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => return false,
            }
        }

        let (hdr_end, delim_len) = header_end.unwrap();
        let header_str = match std::str::from_utf8(&buf[..hdr_end]) {
            Ok(s) => s,
            Err(_) => return false,
        };

        let meta = match parse_http_response_head(header_str) {
            Some(m) => m,
            None => return false,
        };
        if expected_instance.is_some_and(|expected| meta.daemon_instance.as_deref() != Some(expected)) {
            return false;
        }

        let mut body_raw = buf[hdr_end + delim_len..].to_vec();

        let body_bytes: Vec<u8> = if meta.is_chunked {
            loop {
                match try_decode_chunked(&body_raw) {
                    ChunkedParse::Complete(decoded) => break decoded,
                    ChunkedParse::Invalid => return false,
                    ChunkedParse::Incomplete => {
                        if Instant::now() >= deadline
                            || hdr_end + delim_len + body_raw.len() >= MAX_HEALTH_RESPONSE_BYTES
                        {
                            return false;
                        }
                        match stream.read(&mut tmp) {
                            Ok(0) => return false,
                            Ok(n) => {
                                let remaining_cap =
                                    MAX_HEALTH_RESPONSE_BYTES.saturating_sub(hdr_end + delim_len + body_raw.len());
                                if n > remaining_cap {
                                    return false;
                                }
                                body_raw.extend_from_slice(&tmp[..n]);
                            }
                            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                            Err(_) => return false,
                        }
                    }
                }
            }
        } else if let Some(content_len) = meta.content_length {
            if content_len > MAX_HEALTH_RESPONSE_BYTES {
                return false;
            }
            while body_raw.len() < content_len {
                if Instant::now() >= deadline {
                    return false;
                }
                match stream.read(&mut tmp) {
                    Ok(0) => return false,
                    Ok(n) => {
                        let remaining_cap = MAX_HEALTH_RESPONSE_BYTES.saturating_sub(body_raw.len());
                        let take = n.min(remaining_cap);
                        body_raw.extend_from_slice(&tmp[..take]);
                        if take < n && body_raw.len() < content_len {
                            return false;
                        }
                    }
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => return false,
                }
            }
            body_raw.truncate(content_len);
            body_raw
        } else {
            loop {
                if Instant::now() >= deadline {
                    return false;
                }
                match stream.read(&mut tmp) {
                    Ok(0) => break,
                    Ok(n) => {
                        let remaining_cap = MAX_HEALTH_RESPONSE_BYTES.saturating_sub(body_raw.len());
                        if n > remaining_cap {
                            return false;
                        }
                        body_raw.extend_from_slice(&tmp[..n]);
                    }
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => return false,
                }
            }
            body_raw
        };

        let val: serde_json::Value = match serde_json::from_slice(&body_bytes) {
            Ok(v) => v,
            Err(_) => return false,
        };

        let status_ok = val.get("status").and_then(|v| v.as_str()) == Some("ok");
        let db_connected = val
            .get("database")
            .and_then(|d| d.get("connected"))
            .and_then(|c| c.as_bool())
            == Some(true);

        status_ok && db_connected
    }

    pub fn resolve_data_dir() -> PathBuf {
        if let Ok(val) = std::env::var("KIN_DATA_DIR") {
            if !val.trim().is_empty() {
                return PathBuf::from(val.trim());
            }
        }
        #[cfg(windows)]
        {
            if let Ok(appdata) = std::env::var("APPDATA") {
                return PathBuf::from(appdata).join("kin");
            }
            if let Ok(userprofile) = std::env::var("USERPROFILE") {
                return PathBuf::from(userprofile).join("AppData").join("Roaming").join("kin");
            }
        }
        #[cfg(target_os = "macos")]
        {
            if let Ok(home) = std::env::var("HOME") {
                return PathBuf::from(home).join("Library").join("Application Support").join("kin");
            }
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
                return PathBuf::from(xdg).join("kin");
            }
            if let Ok(home) = std::env::var("HOME") {
                return PathBuf::from(home).join(".local").join("share").join("kin");
            }
        }
        PathBuf::from(".kin")
    }

    pub fn resolve_port() -> u16 {
        std::env::var("KIN_PORT")
            .ok()
            .and_then(|p| p.trim().parse::<u16>().ok())
            .filter(|&p| p > 0)
            .unwrap_or(54321)
    }

    fn clear_and_terminate_tracked_on_abort() {
        // Strict global lock order: SHUTDOWN_MUTEX -> TRACKED_CHILD.
        let _shutdown_guard = get_shutdown_mutex().lock().unwrap_or_else(|p| p.into_inner());
        *READY_IPC_TOKEN.lock().unwrap_or_else(|p| p.into_inner()) = None;
        let maybe_child = {
            let mut guard = get_tracked_child().lock().unwrap_or_else(|p| p.into_inner());
            guard.take()
        };
        if let Some(mut c) = maybe_child {
            let _ = Self::terminate_child_gracefully(&mut c, Duration::from_millis(500));
            #[cfg(unix)]
            unix_impl::UnixProcessSupervisor::cleanup_remaining_if_any();
        }
    }

    pub fn ready_ipc_token() -> Option<String> {
        let _shutdown_guard = get_shutdown_mutex().lock().unwrap_or_else(|p| p.into_inner());
        let mut child = get_tracked_child().lock().unwrap_or_else(|p| p.into_inner());
        let mut ready = READY_IPC_TOKEN.lock().unwrap_or_else(|p| p.into_inner());
        if !child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(None))) {
            *ready = None;
        }
        ready.clone()
    }

    fn publish_ipc_token(start_epoch: u64, token: &str) -> Result<(), String> {
        let _shutdown_guard = get_shutdown_mutex().lock().unwrap_or_else(|p| p.into_inner());
        let mut child = get_tracked_child().lock().unwrap_or_else(|p| p.into_inner());
        if SUPERVISOR_EPOCH.load(Ordering::SeqCst) != start_epoch ||
            !child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(None))) {
            return Err("The verified KIN sidecar stopped during startup".to_string());
        }
        *READY_IPC_TOKEN.lock().unwrap_or_else(|p| p.into_inner()) = Some(token.to_string());
        Ok(())
    }

    pub fn spawn_core_daemon_if_needed() -> Result<(), String> {
        let _startup_guard = STARTUP_MUTEX.lock().unwrap_or_else(|p| p.into_inner());
        let start_epoch = SUPERVISOR_EPOCH.load(Ordering::SeqCst);
        let port = Self::resolve_port();
        if Self::ready_ipc_token().is_some() {
            return Ok(());
        }
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        if TcpStream::connect_timeout(&addr, HEALTH_CONNECT_TIMEOUT).is_ok() {
            return Err(format!("Port {port} is already in use. Close the other listener or start KIN with a different KIN_PORT."));
        }

        crate::log_diagnostic(&format!(
            "[KIN SUPERVISOR] Daemon not detected on port {}. Checking for the sidecar...",
            port
        ));

        let dev_dir = if cfg!(debug_assertions) { std::env::current_dir().ok() } else { None };
        let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|p| p.to_path_buf()));

        // 1. Check for standalone sidecar binary matching current target OS/arch
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        let sidecar_names = ["kin-core-x86_64-pc-windows-msvc.exe", "kin-core-x86_64-pc-windows-gnu.exe", "kin-core.exe"];
        #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
        let sidecar_names = ["kin-core-aarch64-pc-windows-msvc.exe", "kin-core.exe"];
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        let sidecar_names = ["kin-core-x86_64-unknown-linux-gnu", "kin-core"];
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        let sidecar_names = ["kin-core-aarch64-unknown-linux-gnu", "kin-core"];
        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        let sidecar_names = ["kin-core-x86_64-apple-darwin", "kin-core"];
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        let sidecar_names = ["kin-core-aarch64-apple-darwin", "kin-core"];
        #[cfg(not(any(
            all(target_os = "windows", target_arch = "x86_64"),
            all(target_os = "windows", target_arch = "aarch64"),
            all(target_os = "linux", target_arch = "x86_64"),
            all(target_os = "linux", target_arch = "aarch64"),
            all(target_os = "macos", target_arch = "x86_64"),
            all(target_os = "macos", target_arch = "aarch64")
        )))]
        let sidecar_names = ["kin-core"];

        if let Some(sidecar_path) = find_sidecar(exe_dir.as_deref(), dev_dir.as_deref(), &sidecar_names) {
            if SUPERVISOR_EPOCH.load(Ordering::SeqCst) != start_epoch {
                return Err("Shutdown invoked during daemon startup".to_string());
            }

            println!("[KIN SUPERVISOR] Found standalone sidecar binary at: {:?}", sidecar_path);
            let mut command = Command::new(&sidecar_path);
            command.env("KIN_PORT", port.to_string());
            let (token, instance) = configure_desktop_session(&mut command)?;
            let kin_data_dir = Self::resolve_data_dir();
            let _ = std::fs::create_dir_all(&kin_data_dir);
            command.env("KIN_DATA_DIR", kin_data_dir.to_string_lossy().to_string());
            let log_file_path = kin_data_dir.join("kin-core.log");
            if let Ok(file) = std::fs::OpenOptions::new().create(true).append(true).open(&log_file_path) {
                if let Ok(err_file) = file.try_clone() {
                    command.stdout(file);
                    command.stderr(err_file);
                }
            }
            command.current_dir(&kin_data_dir);
            command.stdin(Stdio::piped());

            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                // CREATE_NO_WINDOW = 0x08000000
                command.creation_flags(0x08000000);
            }
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                command.process_group(0);
            }

            let child = command.spawn().map_err(|e| format!("Failed to spawn sidecar daemon: {}", e))?;

            #[cfg(windows)]
            {
                use std::os::windows::io::AsRawHandle;
                if let Err(e) = Self::assign_raw_handle(child.as_raw_handle()) {
                    crate::log_diagnostic(&format!(
                        "[KIN SUPERVISOR WARNING] Could not assign sidecar process to Job Object: {}",
                        e
                    ));
                } else {
                    crate::log_diagnostic("[KIN SUPERVISOR] Sidecar process successfully assigned to Job Object.");
                }
            }
            #[cfg(unix)]
            {
                let pid = child.id() as i32;
                if let Err(e) = Self::assign_raw_handle(pid) {
                    crate::log_diagnostic(&format!(
                        "[KIN SUPERVISOR WARNING] Could not register sidecar child pgid: {}",
                        e
                    ));
                }
            }

            Self::track_child(child);
            if SUPERVISOR_EPOCH.load(Ordering::SeqCst) != start_epoch {
                Self::clear_and_terminate_tracked_on_abort();
                return Err("Shutdown invoked during daemon startup".to_string());
            }

            // Wait briefly for daemon port to be ready (80 * 300ms = 24s for cold Defender scans)
            for _ in 0..80 {
                std::thread::sleep(Duration::from_millis(300));
                if SUPERVISOR_EPOCH.load(Ordering::SeqCst) != start_epoch {
                    Self::clear_and_terminate_tracked_on_abort();
                    return Err("Shutdown invoked during daemon startup".to_string());
                }
                let exited_prematurely = {
                    let mut guard = get_tracked_child().lock().unwrap_or_else(|p| p.into_inner());
                    match guard.as_mut() {
                        Some(c) => match c.try_wait() {
                            Ok(Some(status)) => {
                                eprintln!(
                                    "[KIN SUPERVISOR] Sidecar daemon exited prematurely with status: {:?}",
                                    status
                                );
                                guard.take();
                                true
                            }
                            _ => false,
                        },
                        None => return Err("Shutdown invoked during daemon startup".to_string()),
                    }
                };
                if exited_prematurely {
                    break;
                }
                if Self::probe_health_endpoint(port, Some(&instance)) {
                    println!("[KIN SUPERVISOR] Sidecar daemon successfully bound to port {}", port);
                    return Self::publish_ipc_token(start_epoch, &token);
                }
            }

            Self::clear_and_terminate_tracked_on_abort();
            if SUPERVISOR_EPOCH.load(Ordering::SeqCst) != start_epoch {
                return Err("Shutdown invoked during daemon startup".to_string());
            }
            if dev_dir.is_none() {
                return Err("The packaged KIN sidecar did not become ready. Inspect kin-core.log for the startup error.".to_string());
            }
        }

        if SUPERVISOR_EPOCH.load(Ordering::SeqCst) != start_epoch {
            return Err("Shutdown invoked during daemon startup".to_string());
        }

        // 2. Source development can fall back to the local Node runner.
        let Some(current_dir) = dev_dir else {
            return Err("The packaged KIN sidecar is missing. Repair the desktop installation.".to_string());
        };
        let candidate_paths = [
            current_dir.join("core").join("dist").join("start_daemon.js"),
            current_dir.join("dist").join("start_daemon.js"),
            current_dir.join("..").join("core").join("dist").join("start_daemon.js"),
        ];

        let mut found_script: Option<PathBuf> = None;
        for path in &candidate_paths {
            if path.exists() {
                found_script = Some(path.clone());
                break;
            }
        }

        let script_path = match found_script {
            Some(p) => p,
            None => {
                return Err("Unable to locate start_daemon.js or sidecar binary in search paths".to_string());
            }
        };

        let working_dir = {
            let mut cur = script_path.parent().map(|p| p.to_path_buf());
            let mut found = None;
            while let Some(dir) = cur {
                if dir.join("package.json").exists() {
                    found = Some(dir);
                    break;
                }
                cur = dir.parent().map(|p| p.to_path_buf());
            }
            found.unwrap_or_else(|| current_dir.clone())
        };

        let mut command = Command::new("node");
        command.arg(&script_path);
        command.current_dir(&working_dir);
        command.env("KIN_PORT", port.to_string());
        let (token, instance) = configure_desktop_session(&mut command)?;
        let kin_data_dir = Self::resolve_data_dir();
        let _ = std::fs::create_dir_all(&kin_data_dir);
        command.env("KIN_DATA_DIR", kin_data_dir.to_string_lossy().to_string());
        command.stdin(Stdio::piped());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW = 0x08000000
            command.creation_flags(0x08000000);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }

        let child = command.spawn().map_err(|e| format!("Failed to spawn daemon: {}", e))?;

        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            if let Err(e) = Self::assign_raw_handle(child.as_raw_handle()) {
                crate::log_diagnostic(&format!(
                    "[KIN SUPERVISOR WARNING] Could not assign daemon process to Job Object: {}",
                    e
                ));
            } else {
                crate::log_diagnostic("[KIN SUPERVISOR] Daemon process successfully assigned to Job Object.");
            }
        }
        #[cfg(unix)]
        {
            let pid = child.id() as i32;
            if let Err(e) = Self::assign_raw_handle(pid) {
                crate::log_diagnostic(&format!(
                    "[KIN SUPERVISOR WARNING] Could not register daemon child pgid: {}",
                    e
                ));
            }
        }

        Self::track_child(child);
        if SUPERVISOR_EPOCH.load(Ordering::SeqCst) != start_epoch {
            Self::clear_and_terminate_tracked_on_abort();
            return Err("Shutdown invoked during daemon startup".to_string());
        }

        // Wait briefly for daemon port to be ready, actively checking for premature child exit
        for _ in 0..15 {
            std::thread::sleep(Duration::from_millis(300));
            if SUPERVISOR_EPOCH.load(Ordering::SeqCst) != start_epoch {
                Self::clear_and_terminate_tracked_on_abort();
                return Err("Shutdown invoked during daemon startup".to_string());
            }
            let premature_status = {
                let mut guard = get_tracked_child().lock().unwrap_or_else(|p| p.into_inner());
                match guard.as_mut() {
                    Some(c) => match c.try_wait() {
                        Ok(Some(status)) => {
                            guard.take();
                            Some(status)
                        }
                        _ => None,
                    },
                    None => return Err("Shutdown invoked during daemon startup".to_string()),
                }
            };
            if let Some(status) = premature_status {
                let err_msg = format!(
                    "[KIN SUPERVISOR ERROR] Daemon process exited prematurely with status: {:?}",
                    status
                );
                crate::log_diagnostic(&err_msg);
                eprintln!("{}", err_msg);
                return Err(err_msg);
            }
            if Self::probe_health_endpoint(port, Some(&instance)) {
                println!("[KIN SUPERVISOR] Daemon successfully bound to port {}", port);
                return Self::publish_ipc_token(start_epoch, &token);
            }
        }

        let final_status = {
            let mut guard = get_tracked_child().lock().unwrap_or_else(|p| p.into_inner());
            match guard.as_mut() {
                Some(c) => match c.try_wait() {
                    Ok(Some(status)) => {
                        guard.take();
                        Some(status)
                    }
                    _ => None,
                },
                None => return Err("Shutdown invoked during daemon startup".to_string()),
            }
        };
        if let Some(status) = final_status {
            let err_msg = format!("[KIN SUPERVISOR ERROR] Daemon process exited with status: {:?}", status);
            crate::log_diagnostic(&err_msg);
            return Err(err_msg);
        }

        if !Self::probe_health_endpoint(port, Some(&instance)) {
            Self::clear_and_terminate_tracked_on_abort();
            let err_msg = format!(
                "[KIN SUPERVISOR ERROR] Daemon failed to bind to port {} within timeout limit",
                port
            );
            crate::log_diagnostic(&err_msg);
            return Err(err_msg);
        }

        Self::publish_ipc_token(start_epoch, &token)
    }
}

struct HttpResponseHead {
    content_length: Option<usize>,
    is_chunked: bool,
    daemon_instance: Option<String>,
}

enum ChunkedParse {
    Complete(Vec<u8>),
    Incomplete,
    Invalid,
}

fn find_header_end(buf: &[u8]) -> Option<(usize, usize)> {
    let crlf = buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| (p, 4));
    let lf = buf.windows(2).position(|w| w == b"\n\n").map(|p| (p, 2));
    match (crlf, lf) {
        (Some(a), Some(b)) => {
            if a.0 <= b.0 {
                Some(a)
            } else {
                Some(b)
            }
        }
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn parse_http_response_head(head: &str) -> Option<HttpResponseHead> {
    let mut lines = head.split('\n').map(|l| l.trim_end_matches('\r'));
    let status_line = lines.next()?;
    let mut parts = status_line.split_ascii_whitespace();
    let version = parts.next()?;
    let code = parts.next()?;
    if !version.starts_with("HTTP/1.") || code != "200" {
        return None;
    }

    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    let mut daemon_instance = None;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let (name, value) = match line.split_once(':') {
            Some(pair) => pair,
            None => continue,
        };
        let name_lower = name.trim().to_ascii_lowercase();
        let val_trimmed = value.trim();
        if name_lower == "transfer-encoding" {
            if val_trimmed
                .split(',')
                .map(|t| t.trim().to_ascii_lowercase())
                .any(|t| t == "chunked")
            {
                is_chunked = true;
            }
        } else if name_lower == "x-kin-daemon-instance" {
            if daemon_instance.replace(val_trimmed.to_string()).is_some() {
                return None;
            }
        } else if name_lower == "content-length" {
            if val_trimmed.is_empty() || !val_trimmed.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let parsed = val_trimmed.parse::<usize>().ok()?;
            if let Some(prev) = content_length {
                if prev != parsed {
                    return None;
                }
            }
            content_length = Some(parsed);
        }
    }

    Some(HttpResponseHead {
        content_length,
        is_chunked,
        daemon_instance,
    })
}

fn try_decode_chunked(data: &[u8]) -> ChunkedParse {
    let mut out = Vec::new();
    let mut pos = 0usize;

    loop {
        let rest = &data[pos..];
        let line_end = match rest.windows(2).position(|w| w == b"\r\n") {
            Some(idx) => idx,
            None => return ChunkedParse::Incomplete,
        };
        let size_line = match std::str::from_utf8(&rest[..line_end]) {
            Ok(s) => s,
            Err(_) => return ChunkedParse::Invalid,
        };
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        if hex_part.is_empty() || !hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
            return ChunkedParse::Invalid;
        }
        let chunk_size = match usize::from_str_radix(hex_part, 16) {
            Ok(sz) if sz <= MAX_HEALTH_RESPONSE_BYTES => sz,
            _ => return ChunkedParse::Invalid,
        };
        pos += line_end + 2;

        if chunk_size == 0 {
            // Require terminating CRLF (or trailers ending in CRLFCRLF)
            let tail = &data[pos..];
            if tail.starts_with(b"\r\n") {
                return ChunkedParse::Complete(out);
            }
            if tail.windows(4).any(|w| w == b"\r\n\r\n") {
                return ChunkedParse::Complete(out);
            }
            return ChunkedParse::Incomplete;
        }

        if out.len().saturating_add(chunk_size) > MAX_HEALTH_RESPONSE_BYTES {
            return ChunkedParse::Invalid;
        }
        if data.len() < pos + chunk_size + 2 {
            return ChunkedParse::Incomplete;
        }
        out.extend_from_slice(&data[pos..pos + chunk_size]);
        if &data[pos + chunk_size..pos + chunk_size + 2] != b"\r\n" {
            return ChunkedParse::Invalid;
        }
        pos += chunk_size + 2;
    }
}
