use kin_lib::supervisor::{ProcessSupervisor, ShutdownOutcome};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

static SUPERVISOR_TEST_LOCK: Mutex<()> = Mutex::new(());
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Self {
        let id = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "kin_sup_adv_{}_{}_{}",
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

fn wait_for_file(path: &std::path::Path, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if path.exists() {
            return true;
        }
        thread::sleep(Duration::from_millis(15));
    }
    path.exists()
}

fn spawn_node_script(script: &str) -> Child {
    let mut cmd = Command::new("node");
    cmd.arg("-e")
        .arg(script)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    cmd.spawn().expect("Failed to spawn node child for supervisor test")
}

#[test]
fn test_shutdown_waits_for_graceful_stdin_eof_cleanup() {
    let _lock = SUPERVISOR_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let _ = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(200));

    let temp = TempDirGuard::new("graceful");
    let ready_file = temp.path.join("ready.txt");
    let marker_file = temp.path.join("clean.txt");

    let script = format!(
        "const fs = require('fs'); \
         const ready = {}; \
         const marker = {}; \
         let stopping = false; \
         function stop() {{ \
           if (stopping) return; \
           stopping = true; \
           setTimeout(() => {{ fs.writeFileSync(marker, 'clean'); process.exit(0); }}, 150); \
         }} \
         process.stdin.resume(); \
         process.stdin.on('end', stop); \
         process.stdin.on('close', stop); \
         fs.writeFileSync(ready, 'ready');",
        serde_json::to_string(&ready_file.to_string_lossy().to_string()).unwrap(),
        serde_json::to_string(&marker_file.to_string_lossy().to_string()).unwrap(),
    );

    let child = spawn_node_script(&script);
    assert!(
        wait_for_file(&ready_file, Duration::from_secs(10)),
        "Child did not signal ready in time"
    );

    ProcessSupervisor::track_child(child);
    assert!(ProcessSupervisor::has_tracked_child());

    let outcome = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(5000));
    assert_eq!(outcome, ShutdownOutcome::GracefulExit);
    assert!(!ProcessSupervisor::has_tracked_child());
    assert_eq!(
        fs::read_to_string(&marker_file).expect("Marker file must exist before shutdown returns"),
        "clean"
    );
}

#[test]
fn test_shutdown_is_strictly_idempotent() {
    let _lock = SUPERVISOR_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let _ = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(200));

    assert_eq!(
        ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(100)),
        ShutdownOutcome::NoChild
    );

    let temp = TempDirGuard::new("idempotent");
    let ready_file = temp.path.join("ready.txt");
    let script = format!(
        "const fs = require('fs'); \
         process.stdin.resume(); \
         process.stdin.on('end', () => process.exit(0)); \
         process.stdin.on('close', () => process.exit(0)); \
         fs.writeFileSync({}, 'ready');",
        serde_json::to_string(&ready_file.to_string_lossy().to_string()).unwrap()
    );

    let child = spawn_node_script(&script);
    assert!(wait_for_file(&ready_file, Duration::from_secs(10)));

    ProcessSupervisor::track_child(child);
    let first = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(5000));
    assert_eq!(first, ShutdownOutcome::GracefulExit);

    let t0 = Instant::now();
    let second = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(5000));
    assert_eq!(second, ShutdownOutcome::NoChild);
    assert!(t0.elapsed() < Duration::from_millis(1000));
}

#[test]
fn test_shutdown_forces_kill_on_unresponsive_child() {
    let _lock = SUPERVISOR_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let _ = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(200));

    let temp = TempDirGuard::new("forced_kill");
    let ready_file = temp.path.join("ready.txt");
    let script = format!(
        "const fs = require('fs'); \
         process.stdin.resume(); \
         setInterval(() => {{}}, 10000); \
         fs.writeFileSync({}, 'ready');",
        serde_json::to_string(&ready_file.to_string_lossy().to_string()).unwrap()
    );

    let child = spawn_node_script(&script);
    assert!(wait_for_file(&ready_file, Duration::from_secs(10)));

    ProcessSupervisor::track_child(child);
    let t0 = Instant::now();
    let outcome = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(400));
    let elapsed = t0.elapsed();

    assert_eq!(outcome, ShutdownOutcome::ForcedKill);
    assert!(!ProcessSupervisor::has_tracked_child());
    assert!(
        elapsed >= Duration::from_millis(350) && elapsed < Duration::from_millis(5000),
        "Expected forced kill after ~400ms timeout, elapsed: {:?}",
        elapsed
    );
}

#[test]
fn test_shutdown_handles_already_exited_child() {
    let _lock = SUPERVISOR_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let _ = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(200));

    let mut child = spawn_node_script("process.exit(0);");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if child.try_wait().ok().flatten().is_some() {
            break;
        }
        assert!(Instant::now() < deadline, "Child did not exit in time");
        thread::sleep(Duration::from_millis(15));
    }

    ProcessSupervisor::track_child(child);
    let outcome = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(1000));
    assert_eq!(outcome, ShutdownOutcome::AlreadyExited);
    assert!(!ProcessSupervisor::has_tracked_child());
}

#[test]
fn test_concurrent_shutdown_waits_for_in_progress_shutdown() {
    let _lock = SUPERVISOR_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let _ = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(200));

    let temp = TempDirGuard::new("concurrent");
    let ready_file = temp.path.join("ready.txt");
    let stopping_file = temp.path.join("stopping.txt");
    let marker_file = temp.path.join("concurrent_clean.txt");

    let script = format!(
        "const fs = require('fs'); \
         const ready = {}; \
         const stoppingPath = {}; \
         const marker = {}; \
         let stopping = false; \
         function stop() {{ \
           if (stopping) return; \
           stopping = true; \
           fs.writeFileSync(stoppingPath, 'stopping'); \
           setTimeout(() => {{ fs.writeFileSync(marker, 'concurrent_clean'); process.exit(0); }}, 300); \
         }} \
         process.stdin.resume(); \
         process.stdin.on('end', stop); \
         process.stdin.on('close', stop); \
         fs.writeFileSync(ready, 'ready');",
        serde_json::to_string(&ready_file.to_string_lossy().to_string()).unwrap(),
        serde_json::to_string(&stopping_file.to_string_lossy().to_string()).unwrap(),
        serde_json::to_string(&marker_file.to_string_lossy().to_string()).unwrap(),
    );

    let child = spawn_node_script(&script);
    assert!(wait_for_file(&ready_file, Duration::from_secs(10)));
    ProcessSupervisor::track_child(child);

    let handle_a = thread::spawn(|| {
        ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(4000))
    });

    assert!(
        wait_for_file(&stopping_file, Duration::from_secs(10)),
        "First shutdown did not close child stdin to enter stop() in time"
    );

    let outcome_b = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(4000));
    assert!(
        marker_file.exists(),
        "Second concurrent shutdown() returned BEFORE first shutdown finished child teardown!"
    );
    assert_eq!(outcome_b, ShutdownOutcome::NoChild);

    let outcome_a = handle_a.join().expect("Thread A panicked");
    assert_eq!(outcome_a, ShutdownOutcome::GracefulExit);
}

#[test]
fn test_resolve_port_trims_and_rejects_zero() {
    let _lock = SUPERVISOR_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let prev = std::env::var("KIN_PORT").ok();

    std::env::set_var("KIN_PORT", "  58123 \n");
    assert_eq!(ProcessSupervisor::resolve_port(), 58123);

    std::env::set_var("KIN_PORT", "0");
    assert_eq!(ProcessSupervisor::resolve_port(), 54321);

    std::env::set_var("KIN_PORT", "invalid_port");
    assert_eq!(ProcessSupervisor::resolve_port(), 54321);

    std::env::remove_var("KIN_PORT");
    assert_eq!(ProcessSupervisor::resolve_port(), 54321);

    if let Some(v) = prev {
        std::env::set_var("KIN_PORT", v);
    }
}

fn spawn_one_shot_tcp_server<F>(handler: F) -> (u16, thread::JoinHandle<()>)
where
    F: FnOnce(std::net::TcpStream) + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").expect("Bind ephemeral port");
    let port = listener.local_addr().unwrap().port();
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let handle = thread::spawn(move || {
        let _ = ready_tx.send(());
        if let Ok((stream, _)) = listener.accept() {
            handler(stream);
        }
    });
    let _ = ready_rx.recv_timeout(Duration::from_secs(5));
    (port, handle)
}

#[test]
fn test_is_daemon_active_false_on_port_zero_and_closed_port() {
    assert!(!ProcessSupervisor::is_daemon_active(0));

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let closed_port = listener.local_addr().unwrap().port();
    drop(listener);
    assert!(!ProcessSupervisor::is_daemon_active(closed_port));
}

#[test]
fn test_is_daemon_active_false_on_non_http_raw_socket() {
    let (port, handle) = spawn_one_shot_tcp_server(|mut stream| {
        let _ = stream.write_all(b"+PONG\r\n");
        let _ = stream.flush();
    });
    assert!(!ProcessSupervisor::is_daemon_active(port));
    let _ = handle.join();
}

#[test]
fn test_is_daemon_active_false_on_silent_timeout_socket() {
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let (port, handle) = spawn_one_shot_tcp_server(move |mut stream| {
        let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
        let mut buf = [0u8; 512];
        let _ = stream.read(&mut buf);
        let _ = done_rx.recv_timeout(Duration::from_millis(3000));
        drop(stream);
    });
    let t0 = Instant::now();
    assert!(!ProcessSupervisor::is_daemon_active(port));
    assert!(
        t0.elapsed() < Duration::from_millis(3000),
        "Health probe took too long on silent socket: {:?}",
        t0.elapsed()
    );
    let _ = done_tx.send(());
    let _ = handle.join();
}

#[test]
fn test_is_daemon_active_false_on_http_500_even_with_ok_json() {
    let (port, handle) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let body = r#"{"status":"ok","database":{"connected":true}}"#;
        let resp = format!(
            "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
    });
    assert!(!ProcessSupervisor::is_daemon_active(port));
    let _ = handle.join();
}

#[test]
fn test_is_daemon_active_false_on_http_200_html_and_non_kin_json() {
    let invalid_bodies = [
        ("text/html", "<html><body>Not KIN</body></html>"),
        ("application/json", r#"{"ok":true}"#),
        ("application/json", r#"{"status":"ok"}"#),
        ("application/json", r#"{"status":"ok","database":{"connected":false}}"#),
        ("application/json", r#"{"status":"degraded","database":{"connected":true}}"#),
    ];

    for (ctype, body) in invalid_bodies {
        let ctype = ctype.to_string();
        let body_owned = body.to_string();
        let (port, handle) = spawn_one_shot_tcp_server(move |mut stream| {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                ctype,
                body_owned.len(),
                body_owned
            );
            let _ = stream.write_all(resp.as_bytes());
        });
        assert!(
            !ProcessSupervisor::is_daemon_active(port),
            "Expected non-KIN payload '{}' to fail health validation",
            body
        );
        let _ = handle.join();
    }
}

#[test]
fn test_is_daemon_active_true_on_valid_kin_health_json_and_verifies_request() {
    let captured_req = Arc::new(Mutex::new(String::new()));
    let captured_clone = Arc::clone(&captured_req);

    let (port, handle) = spawn_one_shot_tcp_server(move |mut stream| {
        let mut buf = [0u8; 2048];
        let n = stream.read(&mut buf).unwrap_or(0);
        *captured_clone.lock().unwrap() = String::from_utf8_lossy(&buf[..n]).to_string();

        let body = r#"{"status":"ok","uptime":12.3,"version":"0.1.4","database":{"connected":true,"integrity":"ok","path":"kin_storage.sqlite"}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
    });

    assert!(ProcessSupervisor::is_daemon_active(port));
    let _ = handle.join();

    let req = captured_req.lock().unwrap().clone();
    assert!(req.starts_with("GET /api/health HTTP/1.1\r\n"), "Unexpected request: {}", req);
    assert!(req.to_ascii_lowercase().contains("connection: close"));
}

#[test]
fn test_is_daemon_active_true_on_split_tcp_writes() {
    let (port, handle) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);

        let body = r#"{"status":"ok","database":{"connected":true}}"#;
        let part1 = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n";
        let part2 = format!("Content-Length: {}\r\n\r\n", body.len());
        let (body_a, body_b) = body.split_at(body.len() / 2);

        let _ = stream.write_all(part1.as_bytes());
        let _ = stream.flush();
        thread::sleep(Duration::from_millis(15));
        let _ = stream.write_all(part2.as_bytes());
        let _ = stream.flush();
        thread::sleep(Duration::from_millis(15));
        let _ = stream.write_all(body_a.as_bytes());
        let _ = stream.flush();
        thread::sleep(Duration::from_millis(15));
        let _ = stream.write_all(body_b.as_bytes());
        let _ = stream.flush();
    });

    assert!(ProcessSupervisor::is_daemon_active(port));
    let _ = handle.join();
}

#[test]
fn test_is_daemon_active_true_fast_with_content_length_and_open_keepalive_socket() {
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let (port, handle) = spawn_one_shot_tcp_server(move |mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);

        let body = r#"{"status":"ok","database":{"connected":true}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
        let _ = done_rx.recv_timeout(Duration::from_millis(2500));
    });

    let t0 = Instant::now();
    assert!(ProcessSupervisor::is_daemon_active(port));
    let elapsed = t0.elapsed();
    assert!(
        elapsed < Duration::from_millis(1200),
        "Content-Length response should return immediately without waiting for EOF; elapsed: {:?}",
        elapsed
    );
    let _ = done_tx.send(());
    let _ = handle.join();
}

#[test]
fn test_is_daemon_active_chunked_encoding_and_malformed_edge_cases() {
    // 1. Valid chunked transfer encoding
    let (port_ok, h_ok) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let chunk1 = r#"{"status":"ok","#;
        let chunk2 = r#""database":{"connected":true}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/json\r\n\r\n{:x}\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            chunk1.len(),
            chunk1,
            chunk2.len(),
            chunk2
        );
        let _ = stream.write_all(resp.as_bytes());
    });
    assert!(ProcessSupervisor::is_daemon_active(port_ok));
    let _ = h_ok.join();

    // 2. Truncated Content-Length
    let (port_trunc, h_trunc) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let resp = "HTTP/1.1 200 OK\r\nContent-Length: 200\r\n\r\n{\"status\":\"ok\"}";
        let _ = stream.write_all(resp.as_bytes());
    });
    assert!(!ProcessSupervisor::is_daemon_active(port_trunc));
    let _ = h_trunc.join();

    // 3. Malformed chunked body
    let (port_bad_chunk, h_bad_chunk) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let resp = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nZZZ\r\n{\"status\":\"ok\"}\r\n0\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes());
    });
    assert!(!ProcessSupervisor::is_daemon_active(port_bad_chunk));
    let _ = h_bad_chunk.join();

    // 4. Valid HTTP/1.0 EOF-delimited body without Content-Length
    let (port_eof, h_eof) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let resp = "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"status\":\"ok\",\"database\":{\"connected\":true}}";
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    });
    assert!(ProcessSupervisor::is_daemon_active(port_eof));
    let _ = h_eof.join();
}

#[test]
fn test_track_child_replaces_and_terminates_previous_child() {
    let _lock = SUPERVISOR_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let _ = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(200));

    let temp = TempDirGuard::new("replace_child");
    let ready1 = temp.path.join("ready1.txt");
    let marker1 = temp.path.join("clean1.txt");
    let ready2 = temp.path.join("ready2.txt");

    let script1 = format!(
        "const fs = require('fs'); \
         process.stdin.resume(); \
         const stop = () => {{ fs.writeFileSync({}, 'clean1'); process.exit(0); }}; \
         process.stdin.on('end', stop); \
         process.stdin.on('close', stop); \
         fs.writeFileSync({}, 'ready1');",
        serde_json::to_string(&marker1.to_string_lossy().to_string()).unwrap(),
        serde_json::to_string(&ready1.to_string_lossy().to_string()).unwrap(),
    );
    let script2 = format!(
        "const fs = require('fs'); \
         process.stdin.resume(); \
         process.stdin.on('end', () => process.exit(0)); \
         process.stdin.on('close', () => process.exit(0)); \
         fs.writeFileSync({}, 'ready2');",
        serde_json::to_string(&ready2.to_string_lossy().to_string()).unwrap(),
    );

    let child1 = spawn_node_script(&script1);
    assert!(wait_for_file(&ready1, Duration::from_secs(10)));
    ProcessSupervisor::track_child(child1);

    let child2 = spawn_node_script(&script2);
    assert!(wait_for_file(&ready2, Duration::from_secs(10)));
    ProcessSupervisor::track_child(child2);

    assert_eq!(
        fs::read_to_string(&marker1).expect("Previous tracked child must be terminated when replaced"),
        "clean1"
    );
    assert_eq!(
        ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(2000)),
        ShutdownOutcome::GracefulExit
    );
}

#[test]
fn test_double_init_does_not_kill_job_object_child() {
    let _lock = SUPERVISOR_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let _ = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(200));

    ProcessSupervisor::init().expect("First ProcessSupervisor::init must succeed");

    let temp = TempDirGuard::new("double_init");
    let ready_file = temp.path.join("ready.txt");
    let script = format!(
        "const fs = require('fs'); \
         process.stdin.resume(); \
         process.stdin.on('end', () => process.exit(0)); \
         process.stdin.on('close', () => process.exit(0)); \
         fs.writeFileSync({}, 'ready');",
        serde_json::to_string(&ready_file.to_string_lossy().to_string()).unwrap(),
    );

    let mut child = spawn_node_script(&script);
    assert!(wait_for_file(&ready_file, Duration::from_secs(10)));

    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        ProcessSupervisor::assign_raw_handle(child.as_raw_handle())
            .expect("assign_raw_handle must succeed after first init");
    }

    assert!(
        child.try_wait().expect("try_wait before 2nd init").is_none(),
        "Child must be alive before second init"
    );

    ProcessSupervisor::init().expect("Second ProcessSupervisor::init must be idempotent");
    thread::sleep(Duration::from_millis(50));

    assert!(
        child.try_wait().expect("try_wait after 2nd init").is_none(),
        "Second ProcessSupervisor::init must NOT drop active WinJobSupervisor or kill assigned child"
    );

    ProcessSupervisor::track_child(child);
    assert_eq!(
        ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(2000)),
        ShutdownOutcome::GracefulExit
    );
}

#[test]
fn test_track_child_and_concurrent_shutdown_waits_for_old_child_teardown() {
    let _lock = SUPERVISOR_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let _ = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(200));

    let temp = TempDirGuard::new("track_concurrent_shutdown");
    let ready1 = temp.path.join("ready1.txt");
    let stopping1 = temp.path.join("stopping1.txt");
    let marker1 = temp.path.join("marker1.txt");
    let ready2 = temp.path.join("ready2.txt");

    let script1 = format!(
        "const fs = require('fs'); \
         const ready = {}; \
         const stoppingPath = {}; \
         const marker = {}; \
         let stopping = false; \
         function stop() {{ \
           if (stopping) return; \
           stopping = true; \
           fs.writeFileSync(stoppingPath, 'stopping1'); \
           setTimeout(() => {{ fs.writeFileSync(marker, 'done1'); process.exit(0); }}, 150); \
         }} \
         process.stdin.resume(); \
         process.stdin.on('end', stop); \
         process.stdin.on('close', stop); \
         fs.writeFileSync(ready, 'ready1');",
        serde_json::to_string(&ready1.to_string_lossy().to_string()).unwrap(),
        serde_json::to_string(&stopping1.to_string_lossy().to_string()).unwrap(),
        serde_json::to_string(&marker1.to_string_lossy().to_string()).unwrap(),
    );
    let script2 = format!(
        "const fs = require('fs'); \
         process.stdin.resume(); \
         process.stdin.on('end', () => process.exit(0)); \
         process.stdin.on('close', () => process.exit(0)); \
         fs.writeFileSync({}, 'ready2');",
        serde_json::to_string(&ready2.to_string_lossy().to_string()).unwrap(),
    );

    let child1 = spawn_node_script(&script1);
    assert!(wait_for_file(&ready1, Duration::from_secs(10)));
    ProcessSupervisor::track_child(child1);

    let child2 = spawn_node_script(&script2);
    assert!(wait_for_file(&ready2, Duration::from_secs(10)));

    let track_handle = thread::spawn(move || {
        ProcessSupervisor::track_child(child2);
    });

    assert!(
        wait_for_file(&stopping1, Duration::from_secs(10)),
        "Concurrent track_child did not close child1 stdin to enter stop() in time"
    );

    let outcome = ProcessSupervisor::shutdown_with_timeout(Duration::from_millis(5000));
    assert!(
        marker1.exists(),
        "shutdown_with_timeout returned BEFORE concurrent track_child finished terminating replaced child1"
    );
    assert_eq!(outcome, ShutdownOutcome::GracefulExit);
    track_handle.join().expect("track_child thread panicked");
}

#[test]
fn test_is_daemon_active_lf_headers_with_crlf_inside_json_body() {
    let (port, handle) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let body = "{\r\n\r\n\"status\":\"ok\",\"database\":{\"connected\":true}}";
        let resp = format!(
            "HTTP/1.1 200 OK\nContent-Type: application/json\nContent-Length: {}\n\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    });
    assert!(
        ProcessSupervisor::is_daemon_active(port),
        "LF header boundary must win over later \\r\\n\\r\\n inside JSON body"
    );
    let _ = handle.join();
}

#[test]
fn test_is_daemon_active_transfer_encoding_token_matching() {
    // 1. x-notchunked must NOT be misclassified as chunked; falls back to Content-Length
    let (port_non_chunked, h1) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let body = r#"{"status":"ok","database":{"connected":true}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: x-notchunked\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    });
    assert!(
        ProcessSupervisor::is_daemon_active(port_non_chunked),
        "Transfer-Encoding: x-notchunked must not be misclassified as chunked"
    );
    let _ = h1.join();

    // 2. x-notchunked with chunk-framed body must NOT decode as chunked
    let (port_not_decoded, h2) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let body = r#"{"status":"ok","database":{"connected":true}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: x-notchunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    });
    assert!(
        !ProcessSupervisor::is_daemon_active(port_not_decoded),
        "Transfer-Encoding: x-notchunked must not trigger chunked decoding"
    );
    let _ = h2.join();

    // 3. Comma-separated token list containing "CHUNKED" must still decode
    let (port_token, h3) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let body = r#"{"status":"ok","database":{"connected":true}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: identity, CHUNKED\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    });
    assert!(ProcessSupervisor::is_daemon_active(port_token));
    let _ = h3.join();
}

#[test]
fn test_is_daemon_active_rejects_plus_prefixed_content_length_and_chunk_size() {
    // 1. Content-Length: +45 must be rejected
    let (port_cl, h_cl) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let resp = "HTTP/1.1 200 OK\r\nContent-Length: +45\r\n\r\n{\"status\":\"ok\",\"database\":{\"connected\":true}}";
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    });
    assert!(
        !ProcessSupervisor::is_daemon_active(port_cl),
        "Content-Length with leading '+' must be rejected"
    );
    let _ = h_cl.join();

    // 2. Chunk size +2d must be rejected
    let (port_chunk, h_chunk) = spawn_one_shot_tcp_server(|mut stream| {
        let mut buf = [0u8; 1024];
        let _ = stream.read(&mut buf);
        let resp = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n+2d\r\n{\"status\":\"ok\",\"database\":{\"connected\":true}}\r\n0\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    });
    assert!(
        !ProcessSupervisor::is_daemon_active(port_chunk),
        "Chunk size with leading '+' must be rejected"
    );
    let _ = h_chunk.join();
}
