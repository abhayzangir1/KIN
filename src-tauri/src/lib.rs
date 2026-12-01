// ============================================================================
// KIN DESKTOP SHELL — TAURI 2 NATIVE RUNTIME
// ============================================================================

pub mod ipc;
pub mod jail;
pub mod supervisor;

use ipc::{
    close_window, get_ipc_token, is_window_maximized, minimize_window, pick_folder,
    toggle_maximize_window,
};
use jail::validate_jail_path;
use supervisor::ProcessSupervisor;
use std::fs::OpenOptions;
use std::io::Write;
use std::panic;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct WindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub is_maximized: bool,
}

pub const MIN_WINDOW_WIDTH: u32 = 1000;
pub const MIN_WINDOW_HEIGHT: u32 = 650;
pub const DEFAULT_WINDOW_WIDTH: u32 = 1400;
pub const DEFAULT_WINDOW_HEIGHT: u32 = 900;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

pub fn clamp_window_state_to_monitors(mut state: WindowState, monitor_bounds: &[MonitorRect]) -> WindowState {
    // 1. Enforce minimum operational window dimensions (minWidth: 1000, minHeight: 650)
    state.width = state.width.max(MIN_WINDOW_WIDTH);
    state.height = state.height.max(MIN_WINDOW_HEIGHT);

    if monitor_bounds.is_empty() {
        state.x = state.x.max(0);
        state.y = state.y.max(0);
        return state;
    }

    // 2. Validate that at least 100x100 of the window lies within an active monitor
    let mut is_on_any_monitor = false;
    for m in monitor_bounds {
        let m_right = m.x as i64 + m.width as i64;
        let m_bottom = m.y as i64 + m.height as i64;
        let win_right = state.x as i64 + state.width as i64;
        let win_bottom = state.y as i64 + state.height as i64;

        let overlap_left = (state.x as i64).max(m.x as i64);
        let overlap_top = (state.y as i64).max(m.y as i64);
        let overlap_right = win_right.min(m_right);
        let overlap_bottom = win_bottom.min(m_bottom);

        if overlap_right > overlap_left + 100 && overlap_bottom > overlap_top + 100 {
            is_on_any_monitor = true;
            break;
        }
    }

    if !is_on_any_monitor {
        // Window was off-screen (e.g. disconnected secondary monitor). Reset to safe primary monitor center.
        let primary = &monitor_bounds[0];
        let clamped_w = state.width.min(primary.width).max(MIN_WINDOW_WIDTH);
        let clamped_h = state.height.min(primary.height).max(MIN_WINDOW_HEIGHT);
        state.width = clamped_w;
        state.height = clamped_h;
        let offset_x = ((primary.width.saturating_sub(clamped_w)) / 2).min(i32::MAX as u32) as i32;
        let offset_y = ((primary.height.saturating_sub(clamped_h)) / 2).min(i32::MAX as u32) as i32;
        state.x = primary.x.saturating_add(offset_x);
        state.y = primary.y.saturating_add(offset_y);
    }

    state
}

pub fn window_state_path() -> std::path::PathBuf {
    let base = ProcessSupervisor::resolve_data_dir();
    let kin_dir = base.join(".kin");
    if !kin_dir.exists() {
        let _ = std::fs::create_dir_all(&kin_dir);
    }
    kin_dir.join("window_state.json")
}

struct DebounceState<T> {
    pending: Option<T>,
    deadline: Option<Instant>,
    stopped: bool,
}

struct DebouncedInner<T> {
    state: Mutex<DebounceState<T>>,
    cv: Condvar,
    handler: Mutex<Box<dyn FnMut(T) + Send>>,
    running_handler_thread: Mutex<Option<thread::ThreadId>>,
}

struct RunningThreadGuard<'a> {
    slot: &'a Mutex<Option<thread::ThreadId>>,
}

impl<'a> RunningThreadGuard<'a> {
    fn set(slot: &'a Mutex<Option<thread::ThreadId>>, id: thread::ThreadId) -> Self {
        let mut guard = slot.lock().unwrap_or_else(|p| p.into_inner());
        *guard = Some(id);
        Self { slot }
    }
}

impl Drop for RunningThreadGuard<'_> {
    fn drop(&mut self) {
        let mut guard = self.slot.lock().unwrap_or_else(|p| p.into_inner());
        *guard = None;
    }
}

/// Bounded single-worker debouncer with sliding deadline, cancellation, synchronous flush, and idempotent shutdown.
pub struct DebouncedWorker<T: Send + 'static> {
    inner: Arc<DebouncedInner<T>>,
    delay: Duration,
    worker: Mutex<Option<thread::JoinHandle<()>>>,
}

impl<T: Send + 'static> DebouncedWorker<T> {
    pub fn new<F>(delay: Duration, on_flush: F) -> Self
    where
        F: FnMut(T) + Send + 'static,
    {
        let inner = Arc::new(DebouncedInner {
            state: Mutex::new(DebounceState {
                pending: None,
                deadline: None,
                stopped: false,
            }),
            cv: Condvar::new(),
            handler: Mutex::new(Box::new(on_flush)),
            running_handler_thread: Mutex::new(None),
        });

        let inner_worker = Arc::clone(&inner);
        let worker_fn = move || loop {
            {
                let mut guard = inner_worker.state.lock().unwrap_or_else(|p| p.into_inner());
                loop {
                    if guard.stopped {
                        return;
                    }
                    match (guard.pending.is_some(), guard.deadline) {
                        (true, Some(deadline)) => {
                            let now = Instant::now();
                            if now >= deadline {
                                break;
                            }
                            let wait_dur = deadline.saturating_duration_since(now);
                            let (next_guard, _) = inner_worker
                                .cv
                                .wait_timeout(guard, wait_dur)
                                .unwrap_or_else(|p| p.into_inner());
                            guard = next_guard;
                        }
                        _ => {
                            guard = inner_worker
                                .cv
                                .wait(guard)
                                .unwrap_or_else(|p| p.into_inner());
                        }
                    }
                }
            }

            // Strict lock order for execution: handler -> running_handler_thread (leaf) / state.
            // Item is taken only after acquiring handler so flush() cannot overtake an already-dequeued item.
            let mut handler = inner_worker.handler.lock().unwrap_or_else(|p| p.into_inner());
            let _running_guard = RunningThreadGuard::set(
                &inner_worker.running_handler_thread,
                thread::current().id(),
            );

            let item_to_run = {
                let mut guard = inner_worker.state.lock().unwrap_or_else(|p| p.into_inner());
                if guard.stopped {
                    return;
                }
                match (guard.pending.is_some(), guard.deadline) {
                    (true, Some(deadline)) if Instant::now() >= deadline => {
                        guard.deadline = None;
                        guard.pending.take()
                    }
                    _ => None,
                }
            };

            if let Some(val) = item_to_run {
                (handler)(val);
            }
        };

        let handle = thread::Builder::new()
            .name("kin-debouncer".to_string())
            .spawn(worker_fn)
            .expect("Failed to spawn kin-debouncer worker thread");

        Self {
            inner,
            delay,
            worker: Mutex::new(Some(handle)),
        }
    }

    pub fn schedule(&self, item: T) {
        let mut guard = self.inner.state.lock().unwrap_or_else(|p| p.into_inner());
        if guard.stopped {
            return;
        }
        guard.pending = Some(item);
        guard.deadline = Some(Instant::now() + self.delay);
        self.inner.cv.notify_all();
    }

    pub fn cancel(&self) {
        let mut guard = self.inner.state.lock().unwrap_or_else(|p| p.into_inner());
        guard.pending = None;
        guard.deadline = None;
        self.inner.cv.notify_all();
    }

    /// Flushes any pending item synchronously and waits for any in-flight worker execution to complete.
    /// Returns `false` immediately as a safe no-op if called re-entrantly from inside `on_flush`.
    pub fn flush(&self) -> bool {
        {
            let running = self
                .inner
                .running_handler_thread
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if *running == Some(thread::current().id()) {
                return false;
            }
        }

        let mut handler = self.inner.handler.lock().unwrap_or_else(|p| p.into_inner());
        let _running_guard = RunningThreadGuard::set(
            &self.inner.running_handler_thread,
            thread::current().id(),
        );

        let item = {
            let mut guard = self.inner.state.lock().unwrap_or_else(|p| p.into_inner());
            if guard.stopped {
                return false;
            }
            guard.deadline = None;
            guard.pending.take()
        };

        if let Some(val) = item {
            (handler)(val);
            true
        } else {
            false
        }
    }

    pub fn shutdown(&self) {
        {
            let mut guard = self.inner.state.lock().unwrap_or_else(|p| p.into_inner());
            guard.stopped = true;
            guard.pending = None;
            guard.deadline = None;
            self.inner.cv.notify_all();
        }
        let is_reentrant_handler = *self
            .inner
            .running_handler_thread
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            == Some(thread::current().id());
        if !is_reentrant_handler {
            let mut w_guard = self.worker.lock().unwrap_or_else(|p| p.into_inner());
            let should_join = w_guard
                .as_ref()
                .map_or(false, |h| h.thread().id() != thread::current().id());
            if should_join {
                if let Some(h) = w_guard.take() {
                    let _ = h.join();
                }
            }
        }
    }
}

impl<T: Send + 'static> Drop for DebouncedWorker<T> {
    fn drop(&mut self) {
        self.shutdown();
    }
}

static WINDOW_SAVE_DEBOUNCER: OnceLock<DebouncedWorker<tauri::Window>> = OnceLock::new();
static WINDOW_SAVE_LOCK: Mutex<()> = Mutex::new(());

fn window_save_debouncer() -> &'static DebouncedWorker<tauri::Window> {
    WINDOW_SAVE_DEBOUNCER.get_or_init(|| {
        DebouncedWorker::new(Duration::from_millis(300), |win| {
            save_window_state(&win);
        })
    })
}

pub fn save_window_state(window: &tauri::Window) {
    if window.label() != "main" {
        return;
    }
    if window.is_minimized().unwrap_or(false) {
        return;
    }

    let _save_guard = WINDOW_SAVE_LOCK.lock().unwrap_or_else(|p| p.into_inner());

    let is_max = window.is_maximized().unwrap_or(false);
    let path = window_state_path();

    // Preserve prior normal bounds when maximized instead of recording (-8, -8) / full-screen dimensions
    let mut state = if is_max {
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|c| serde_json::from_str::<WindowState>(&c).ok())
            .unwrap_or(WindowState {
                x: 100,
                y: 100,
                width: DEFAULT_WINDOW_WIDTH,
                height: DEFAULT_WINDOW_HEIGHT,
                is_maximized: true,
            })
    } else {
        WindowState {
            x: 100,
            y: 100,
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            is_maximized: false,
        }
    };
    state.is_maximized = is_max;

    if !is_max {
        if let Ok(pos) = window.outer_position() {
            // Skip Windows minimized (-32000, -32000) or maximized (-8, -8) sentinel coordinates
            if pos.x <= -32000 || pos.y <= -32000 || (pos.x == -8 && pos.y == -8) {
                return;
            }
            state.x = pos.x;
            state.y = pos.y;
        }
        if let Ok(size) = window.inner_size() {
            if size.width == 0 || size.height == 0 {
                return;
            }
            state.width = size.width;
            state.height = size.height;
        }
    }

    if let Ok(json) = serde_json::to_string_pretty(&state) {
        let tmp_path = path.with_extension("json.tmp");
        if std::fs::write(&tmp_path, &json).is_ok() {
            if std::fs::rename(&tmp_path, &path).is_err() {
                let _ = std::fs::write(&path, &json);
                let _ = std::fs::remove_file(&tmp_path);
            }
        } else {
            let _ = std::fs::write(&path, &json);
        }
    }
}

pub fn restore_window_state(window: &tauri::Window) {
    let path = window_state_path();
    if path.exists() {
        if let Ok(content) = std::fs::read_to_string(path) {
            if let Ok(raw_state) = serde_json::from_str::<WindowState>(&content) {
                let monitor_rects: Vec<MonitorRect> = window
                    .available_monitors()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|m| {
                        let pos = m.position();
                        let size = m.size();
                        MonitorRect {
                            x: pos.x,
                            y: pos.y,
                            width: size.width,
                            height: size.height,
                        }
                    })
                    .collect();

                let state = clamp_window_state_to_monitors(raw_state, &monitor_rects);

                let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize {
                    width: state.width,
                    height: state.height,
                }));
                let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition {
                    x: state.x,
                    y: state.y,
                }));
                if state.is_maximized {
                    let _ = window.maximize();
                }
            }
        }
    }
}

pub fn log_diagnostic(msg: &str) {
    println!("{}", msg);
    let log_path = ProcessSupervisor::resolve_data_dir().join("kin-desktop.log");
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
    {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(file, "[{}] {}", now, msg);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Panic hook to catch and log any unexpected crashes
    panic::set_hook(Box::new(|info| {
        let err_msg = format!("CRITICAL PANIC: {:?}", info);
        eprintln!("{}", err_msg);
        log_diagnostic(&err_msg);
    }));

    // 1. Initialize native Process Supervisor (Job Object on Windows)
    if let Err(e) = ProcessSupervisor::init() {
        log_diagnostic(&format!("[KIN WARNING] Failed to initialize Native Process Supervisor: {}", e));
    } else {
        log_diagnostic("[KIN CORE] Native Process Supervisor initialized successfully.");
    }

    // 2. Build Tauri application
    let builder = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            get_ipc_token,
            pick_folder,
            validate_jail_path,
            minimize_window,
            toggle_maximize_window,
            close_window,
            is_window_maximized
        ])
        .setup(|app| {
            log_diagnostic(&format!("[KIN SHELL] Tauri 2 desktop shell ready: version {}", app.package_info().version));

            // Restore window state if available
            if let Some(main_window) = app.get_webview_window("main") {
                restore_window_state(&main_window.as_ref().window());
            }

            // System tray menu
            let show_item = MenuItem::with_id(app, "show", "Show KIN", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide", "Hide", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit KIN", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_item, &hide_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    match event.id().as_ref() {
                        "show" => {
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                        }
                        "hide" => {
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.hide();
                            }
                        }
                        "quit" => {
                            if let Some(d) = WINDOW_SAVE_DEBOUNCER.get() {
                                d.flush();
                                d.shutdown();
                            }
                            supervisor::ProcessSupervisor::shutdown();
                            app.exit(0);
                        }
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(window) = app.get_webview_window("main") {
                            if window.is_visible().unwrap_or(false) {
                                let _ = window.hide();
                            } else {
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }

            let _tray = tray_builder.build(app)?;

            let app_handle = app.handle().clone();
            // Asynchronously spawn daemon so main UI thread does not freeze or delay WebView2 initialization
            thread::spawn(move || {
                if let Err(daemon_err) = ProcessSupervisor::spawn_core_daemon_if_needed() {
                    log_diagnostic(&format!("[KIN WARNING] Daemon auto-spawn notice: {}", daemon_err));
                    let _ = app_handle.emit("daemon-error", daemon_err.to_string());
                } else {
                    log_diagnostic("[KIN CORE] Daemon confirmed running and port active.");
                    let _ = app_handle.emit("daemon-ready", ());
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => {
                    if window.label() == "main" {
                        window_save_debouncer().schedule(window.clone());
                    }
                }
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    log_diagnostic(&format!("[KIN SHELL] Window close requested: {}", window.label()));
                    if window.label() == "main" {
                        if let Some(d) = WINDOW_SAVE_DEBOUNCER.get() {
                            d.cancel();
                        }
                        save_window_state(window);
                    }
                    // PRD § 5.4: Close to tray
                    api.prevent_close();
                    let _ = window.hide();
                }
                tauri::WindowEvent::Destroyed => {
                    log_diagnostic(&format!("[KIN SHELL] Window destroyed: {}", window.label()));
                    if window.label() == "main" {
                        if let Some(d) = WINDOW_SAVE_DEBOUNCER.get() {
                            d.cancel();
                        }
                    }
                }
                _ => {}
            }
        });

    let app = match builder.build(tauri::generate_context!()) {
        Ok(a) => a,
        Err(e) => {
            log_diagnostic(&format!("[KIN CRITICAL] Failed to build Tauri app: {:?}", e));
            return;
        }
    };

    log_diagnostic("[KIN SHELL] Entering Tauri run loop...");
    app.run(|_app_handle, event| {
        match event {
            tauri::RunEvent::ExitRequested { api: _, .. } => {
                log_diagnostic("[KIN SHELL] RunEvent::ExitRequested received.");
                supervisor::ProcessSupervisor::shutdown();
            }
            tauri::RunEvent::Exit => {
                log_diagnostic("[KIN SHELL] RunEvent::Exit received.");
                if let Some(d) = WINDOW_SAVE_DEBOUNCER.get() {
                    d.shutdown();
                }
                supervisor::ProcessSupervisor::shutdown();
            }
            tauri::RunEvent::Ready => {
                log_diagnostic("[KIN SHELL] RunEvent::Ready received.");
            }
            _ => {}
        }
    });
    log_diagnostic("[KIN SHELL] Tauri run loop exited.");
}
