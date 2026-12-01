// ============================================================================
// EMPIRICAL CHALLENGER ADVERSARIAL STRESS TEST: WINDOW STATE RESILIENCE
// Tests native Rust WindowState serde resilience under:
// 1. Malformed JSON payloads (truncated, garbage binary, empty string, wrong types)
// 2. Out-of-bounds coordinates (negative x/y, extreme offsets)
// 3. Oversized and sub-minimum dimensions (0, negative u32 overflow, u32::MAX)
// 4. Safe recovery & clamping invariants
// ============================================================================

use kin_lib::WindowState;

#[test]
fn test_window_state_malformed_json_resilience() {
    let malformed_payloads = vec![
        "",                                         // Empty string
        "   ",                                      // Whitespace only
        "{",                                        // Truncated object
        "{\"x\": 100, \"y\": 200",                  // Incomplete JSON
        "null",                                     // JSON null
        "[]",                                       // Array instead of object
        "\"string payload\"",                       // String instead of object
        "12345",                                    // Number instead of object
        "{\"x\": \"not-a-number\"}",                // Type mismatch
        "{\"x\": 100, \"y\": 200, \"width\": -50}", // Negative unsigned integer
        "{\"x\": 100, \"y\": 200, \"width\": 800}", // Missing required fields
        "{corrupted: true}",                        // Invalid JSON syntax
        "\x00\x01\x02\x7E\x7F",                    // Raw binary control bytes
    ];

    for payload in malformed_payloads {
        let result = serde_json::from_str::<WindowState>(payload);
        assert!(
            result.is_err(),
            "Expected malformed payload to fail deserialization safely without panic: '{}'",
            payload
        );
    }

    // Raw invalid UTF-8 bytes via serde_json::from_slice
    let raw_binary_garbage: &[u8] = &[0x00, 0x01, 0x02, 0xFF, 0xFE, 0xAA];
    let slice_result = serde_json::from_slice::<WindowState>(raw_binary_garbage);
    assert!(slice_result.is_err(), "Expected raw binary slice to fail deserialization safely");
}

#[test]
fn test_window_state_roundtrip_serialization_fidelity() {
    let valid_state = WindowState {
        x: 150,
        y: 250,
        width: 1920,
        height: 1080,
        is_maximized: false,
    };

    let serialized = serde_json::to_string_pretty(&valid_state)
        .expect("Serialization of valid WindowState must succeed");
    
    let deserialized: WindowState = serde_json::from_str(&serialized)
        .expect("Deserialization of serialized WindowState must succeed");

    assert_eq!(deserialized.x, 150);
    assert_eq!(deserialized.y, 250);
    assert_eq!(deserialized.width, 1920);
    assert_eq!(deserialized.height, 1080);
    assert!(!deserialized.is_maximized);
}

#[test]
fn test_window_state_boundary_and_out_of_bounds_resilience() {
    // Negative x/y coordinates (valid in multi-monitor setups, but out-of-bounds for primary)
    let negative_pos_json = r#"{
        "x": -1920,
        "y": -1080,
        "width": 1440,
        "height": 900,
        "is_maximized": true
    }"#;

    let res = serde_json::from_str::<WindowState>(negative_pos_json);
    assert!(res.is_ok(), "Negative signed coordinates must parse without error into i32");
    let state = res.unwrap();
    assert_eq!(state.x, -1920);
    assert_eq!(state.y, -1080);
    assert!(state.is_maximized);

    // Clamping oracle function
    fn clamp_window_state(s: WindowState, min_w: u32, min_h: u32, max_w: u32, max_h: u32) -> WindowState {
        WindowState {
            x: s.x.max(0),
            y: s.y.max(0),
            width: s.width.clamp(min_w, max_w),
            height: s.height.clamp(min_h, max_h),
            is_maximized: s.is_maximized,
        }
    }

    let clamped = clamp_window_state(state, 800, 600, 3840, 2160);
    assert_eq!(clamped.x, 0, "Negative x must clamp to safe 0 coordinate");
    assert_eq!(clamped.y, 0, "Negative y must clamp to safe 0 coordinate");
    assert_eq!(clamped.width, 1440);
    assert_eq!(clamped.height, 900);

    // Sub-minimum and oversized dimensions
    let extreme_json = r#"{
        "x": 50,
        "y": 50,
        "width": 100,
        "height": 50,
        "is_maximized": false
    }"#;
    let extreme_state: WindowState = serde_json::from_str(extreme_json).unwrap();
    let clamped_min = clamp_window_state(extreme_state, 800, 600, 3840, 2160);
    assert_eq!(clamped_min.width, 800, "Sub-minimum width must clamp to 800");
    assert_eq!(clamped_min.height, 600, "Sub-minimum height must clamp to 600");

    // Extreme oversized dimensions
    let huge_json = r#"{
        "x": 0,
        "y": 0,
        "width": 100000,
        "height": 50000,
        "is_maximized": false
    }"#;
    let huge_state: WindowState = serde_json::from_str(huge_json).unwrap();
    let clamped_max = clamp_window_state(huge_state, 800, 600, 3840, 2160);
    assert_eq!(clamped_max.width, 3840, "Oversized width must clamp to 3840");
    assert_eq!(clamped_max.height, 2160, "Oversized height must clamp to 2160");
}

#[test]
fn test_native_clamp_window_state_to_monitors() {
    use kin_lib::{clamp_window_state_to_monitors, MonitorRect, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH};

    let primary_monitor = MonitorRect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
    };
    let secondary_monitor = MonitorRect {
        x: 1920,
        y: 0,
        width: 1920,
        height: 1080,
    };
    let monitors = vec![primary_monitor, secondary_monitor];

    // Case 1: Sub-minimum dimensions should be clamped to MIN_WINDOW_WIDTH (1000) and MIN_WINDOW_HEIGHT (650)
    let tiny_state = WindowState {
        x: 100,
        y: 100,
        width: 400,
        height: 300,
        is_maximized: false,
    };
    let clamped_tiny = clamp_window_state_to_monitors(tiny_state, &monitors);
    assert_eq!(clamped_tiny.width, MIN_WINDOW_WIDTH);
    assert_eq!(clamped_tiny.height, MIN_WINDOW_HEIGHT);
    assert_eq!(clamped_tiny.x, 100);
    assert_eq!(clamped_tiny.y, 100);

    // Case 1b: Absolute zero dimensions (0x0) clamped to MIN_WINDOW_WIDTH (1000) and MIN_WINDOW_HEIGHT (650)
    let zero_state = WindowState {
        x: 50,
        y: 50,
        width: 0,
        height: 0,
        is_maximized: false,
    };
    let clamped_zero = clamp_window_state_to_monitors(zero_state, &monitors);
    assert_eq!(clamped_zero.width, MIN_WINDOW_WIDTH);
    assert_eq!(clamped_zero.height, MIN_WINDOW_HEIGHT);
    assert_eq!(clamped_zero.x, 50);
    assert_eq!(clamped_zero.y, 50);

    // Case 2: Window completely off-screen (e.g. was on a 3rd monitor that got disconnected)
    let offscreen_state = WindowState {
        x: 6000,
        y: 3000,
        width: 1400,
        height: 900,
        is_maximized: false,
    };
    let clamped_offscreen = clamp_window_state_to_monitors(offscreen_state, &monitors);
    // Should be recentered onto primary monitor (0, 0)
    assert!(clamped_offscreen.x >= 0 && clamped_offscreen.x < 1920);
    assert!(clamped_offscreen.y >= 0 && clamped_offscreen.y < 1080);
    assert_eq!(clamped_offscreen.width, 1400);
    assert_eq!(clamped_offscreen.height, 900);

    // Case 3: Empty monitors fallback
    let fallback = clamp_window_state_to_monitors(
        WindowState {
            x: -50,
            y: -20,
            width: 800,
            height: 500,
            is_maximized: true,
        },
        &[],
    );
    assert_eq!(fallback.x, 0);
    assert_eq!(fallback.y, 0);
    assert_eq!(fallback.width, MIN_WINDOW_WIDTH);
    assert_eq!(fallback.height, MIN_WINDOW_HEIGHT);
    assert!(fallback.is_maximized);
}

#[test]
fn test_debouncer_coalesces_burst_to_latest_value() {
    use kin_lib::DebouncedWorker;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    for _attempt in 0..5 {
        let (tx, rx) = mpsc::channel::<u32>();
        let worker = DebouncedWorker::new(Duration::from_millis(120), move |val| {
            let _ = tx.send(val);
        });

        let burst_start = Instant::now();
        for i in 1..=200 {
            worker.schedule(i);
        }
        let burst_elapsed = burst_start.elapsed();

        let first = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("DebouncedWorker did not flush coalesced burst within 5s");

        if burst_elapsed >= Duration::from_millis(80) && first != 200 {
            worker.shutdown();
            continue;
        }

        assert_eq!(first, 200);
        worker.shutdown();
        assert!(
            rx.try_recv().is_err(),
            "Expected single coalesced invocation"
        );
        return;
    }

    panic!("Burst scheduling was preempted >= 80ms on all 5 attempts");
}

#[test]
fn test_debouncer_sliding_deadline_waits_for_quiet_period() {
    use kin_lib::DebouncedWorker;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let delay = Duration::from_millis(240);
    let step_sleep = Duration::from_millis(35);

    for _attempt in 0..5 {
        let (tx, rx) = mpsc::channel::<(u32, Instant)>();
        let worker = DebouncedWorker::new(delay, move |val| {
            let _ = tx.send((val, Instant::now()));
        });

        let mut first_sched_done = Instant::now();
        let mut prev_before_sched = Instant::now();
        let mut max_gap = Duration::ZERO;
        let mut before_last = Instant::now();
        let mut after_last = Instant::now();

        for i in 1..=9u32 {
            if i > 1 {
                std::thread::sleep(step_sleep);
            }
            let before_sched = Instant::now();
            worker.schedule(i);
            let after_sched = Instant::now();

            if i == 1 {
                first_sched_done = after_sched;
            } else {
                max_gap = max_gap.max(after_sched.duration_since(prev_before_sched));
            }
            prev_before_sched = before_sched;
            if i == 9 {
                before_last = before_sched;
                after_last = after_sched;
            }
        }

        if max_gap > Duration::from_millis(180)
            || after_last.duration_since(before_last) > Duration::from_millis(60)
            || before_last.duration_since(first_sched_done) < delay
        {
            worker.shutdown();
            continue;
        }

        assert!(
            rx.try_recv().is_err(),
            "Debouncer fired prematurely before quiet period elapsed"
        );

        let (val, fired_at) = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("Sliding debouncer did not fire after quiet period");

        assert_eq!(val, 9);
        assert!(
            fired_at.duration_since(before_last) >= delay,
            "Fired before full quiet period elapsed after last schedule"
        );
        worker.shutdown();
        assert!(
            rx.try_recv().is_err(),
            "Expected exactly one sliding-deadline invocation"
        );
        return;
    }

    panic!("Sliding deadline burst was preempted past threshold on all 5 attempts");
}

#[test]
fn test_debouncer_reuses_single_worker_thread() {
    use kin_lib::DebouncedWorker;
    use std::collections::HashSet;
    use std::sync::mpsc;
    use std::thread::ThreadId;
    use std::time::{Duration, Instant};

    for _attempt in 0..3 {
        let (tx, rx) = mpsc::channel::<(u32, ThreadId)>();
        let worker = DebouncedWorker::new(Duration::from_millis(60), move |val: u32| {
            let _ = tx.send((val, std::thread::current().id()));
        });

        let mut seen_threads = HashSet::new();
        let mut count = 0usize;
        let mut stalled_mid_burst = false;

        for burst in 0..5u32 {
            let burst_start = Instant::now();
            for item in 0..20u32 {
                worker.schedule(burst * 20 + item);
            }
            let burst_elapsed = burst_start.elapsed();

            let (val, tid) = rx
                .recv_timeout(Duration::from_secs(5))
                .unwrap_or_else(|e| panic!("Burst {} did not flush within 5s: {:?}", burst, e));

            if burst_elapsed >= Duration::from_millis(30) && val != burst * 20 + 19 {
                stalled_mid_burst = true;
                break;
            }

            assert_eq!(val, burst * 20 + 19);
            seen_threads.insert(tid);
            count += 1;
        }

        worker.shutdown();
        if stalled_mid_burst {
            continue;
        }

        assert!(
            rx.try_recv().is_err(),
            "Unexpected extra callback after 5 bursts"
        );
        assert_eq!(seen_threads.len(), 1);
        assert_eq!(count, 5);
        return;
    }

    panic!("Burst scheduling was preempted >= 30ms on all 3 attempts");
}

#[test]
fn test_debouncer_cancel_suppresses_pending_save() {
    use kin_lib::DebouncedWorker;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    for _attempt in 0..5 {
        let (tx, rx) = mpsc::channel::<u32>();
        let worker = DebouncedWorker::new(Duration::from_millis(120), move |val| {
            let _ = tx.send(val);
        });

        let t0 = Instant::now();
        worker.schedule(42);
        worker.cancel();
        let cancel_elapsed = t0.elapsed();

        if cancel_elapsed >= Duration::from_millis(60) {
            worker.shutdown();
            continue;
        }

        std::thread::sleep(Duration::from_millis(160));
        assert!(
            rx.try_recv().is_err(),
            "Cancelled item 42 fired unexpectedly"
        );

        worker.schedule(99);
        let val = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("Worker failed to flush sentinel 99 after cancel");
        assert_eq!(val, 99);

        worker.shutdown();
        assert!(rx.try_recv().is_err());
        return;
    }

    panic!("Cancel window was preempted >= 60ms on all 5 attempts");
}

#[test]
fn test_debouncer_flush_runs_synchronously_and_waits_inflight() {
    use kin_lib::DebouncedWorker;
    use std::sync::{mpsc, Arc, Condvar, Mutex};
    use std::time::Duration;

    // Case 1: synchronous flush of pending item before long debounce deadline
    let completed1 = Arc::new(Mutex::new(Vec::<u32>::new()));
    let completed1_clone = Arc::clone(&completed1);
    let worker1 = DebouncedWorker::new(Duration::from_secs(5), move |val: u32| {
        completed1_clone.lock().unwrap().push(val);
    });

    worker1.schedule(99);
    assert!(worker1.flush());
    assert_eq!(completed1.lock().unwrap().clone(), vec![99]);
    worker1.shutdown();

    // Case 2: flush waits for in-flight handler execution to finish via Condvar gate
    let completed2 = Arc::new(Mutex::new(Vec::<u32>::new()));
    let completed2_clone = Arc::clone(&completed2);
    let (started_tx, started_rx) = mpsc::channel::<()>();
    let release_gate = Arc::new((Mutex::new(false), Condvar::new()));
    let release_gate_clone = Arc::clone(&release_gate);

    let worker2 = Arc::new(DebouncedWorker::new(
        Duration::from_millis(10),
        move |val: u32| {
            let _ = started_tx.send(());
            let (lock, cv) = &*release_gate_clone;
            let guard = lock.lock().unwrap();
            let _guard = cv
                .wait_timeout_while(guard, Duration::from_secs(5), |released| !*released)
                .unwrap();
            completed2_clone.lock().unwrap().push(val);
        },
    ));

    worker2.schedule(1);
    started_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("Worker did not enter in-flight handler within 5s");

    let (flush_tx, flush_rx) = mpsc::channel::<bool>();
    let w2 = Arc::clone(&worker2);
    let flush_thread = std::thread::spawn(move || {
        let res = w2.flush();
        let _ = flush_tx.send(res);
    });

    std::thread::sleep(Duration::from_millis(20));
    assert!(
        flush_rx.try_recv().is_err(),
        "flush() returned before in-flight handler finished"
    );
    assert!(completed2.lock().unwrap().is_empty());

    {
        let (lock, cv) = &*release_gate;
        *lock.lock().unwrap() = true;
        cv.notify_all();
    }

    let had_pending = flush_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("flush() did not unblock after handler completed");
    flush_thread.join().expect("flush thread panicked");

    assert!(!had_pending);
    assert_eq!(completed2.lock().unwrap().clone(), vec![1]);

    worker2.shutdown();
}

#[test]
fn test_debouncer_shutdown_is_idempotent_and_rejects_new_schedules() {
    use kin_lib::DebouncedWorker;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    let fired = Arc::new(Mutex::new(Vec::<u32>::new()));
    let fired_clone = Arc::clone(&fired);

    let worker = DebouncedWorker::new(Duration::from_secs(5), move |val| {
        fired_clone.lock().unwrap().push(val);
    });

    worker.schedule(10);
    worker.shutdown();
    worker.shutdown();
    worker.schedule(20);
    assert!(!worker.flush());

    assert!(fired.lock().unwrap().is_empty());
}

#[test]
fn test_clamp_window_state_u32_max_and_i32_max_no_overflow() {
    use kin_lib::{clamp_window_state_to_monitors, MonitorRect};

    let monitors = vec![MonitorRect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
    }];

    // Adversarial u32::MAX / i32::MAX values must not panic or wrap in i32 arithmetic
    let extreme_on_screen = WindowState {
        x: 100,
        y: 100,
        width: u32::MAX,
        height: u32::MAX,
        is_maximized: false,
    };
    let res1 = clamp_window_state_to_monitors(extreme_on_screen, &monitors);
    assert_eq!(res1.x, 100);
    assert_eq!(res1.y, 100);

    let extreme_off_screen = WindowState {
        x: i32::MAX - 5,
        y: i32::MAX - 5,
        width: u32::MAX,
        height: u32::MAX,
        is_maximized: false,
    };
    let res2 = clamp_window_state_to_monitors(extreme_off_screen, &monitors);
    assert_eq!(res2.width, 1920);
    assert_eq!(res2.height, 1080);
    assert_eq!(res2.x, 0);
    assert_eq!(res2.y, 0);
}

#[test]
fn test_clamp_window_state_100px_overlap_boundary_and_negative_secondary_monitor() {
    use kin_lib::{clamp_window_state_to_monitors, MonitorRect};

    let monitors = vec![
        MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        },
        MonitorRect {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
        },
    ];

    // Valid position on negative-X secondary monitor must be preserved
    let on_secondary = WindowState {
        x: -1600,
        y: 100,
        width: 1200,
        height: 800,
        is_maximized: false,
    };
    let preserved = clamp_window_state_to_monitors(on_secondary.clone(), &monitors);
    assert_eq!(preserved, on_secondary);

    // Exactly 100px overlap on primary right edge (1920 - 1820 = 100, NOT > 100) must reset
    let barely_off = WindowState {
        x: 1820,
        y: 100,
        width: 1200,
        height: 800,
        is_maximized: false,
    };
    let reset = clamp_window_state_to_monitors(barely_off, &monitors);
    assert!(reset.x >= 0 && reset.x < 1920 - 100);

    // 101px overlap (1920 - 1819 = 101 > 100) is kept
    let barely_on = WindowState {
        x: 1819,
        y: 100,
        width: 1200,
        height: 800,
        is_maximized: false,
    };
    let kept = clamp_window_state_to_monitors(barely_on.clone(), &monitors);
    assert_eq!(kept, barely_on);
}

#[test]
fn test_debouncer_reentrant_flush_inside_handler_does_not_deadlock() {
    use kin_lib::DebouncedWorker;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::Duration;

    let (done_tx, done_rx) = mpsc::channel();
    let flush_result = Arc::new(Mutex::new(None::<bool>));
    let invoked = Arc::new(AtomicBool::new(false));
    let worker_slot: Arc<Mutex<Option<Arc<DebouncedWorker<u32>>>>> = Arc::new(Mutex::new(None));

    let flush_result_clone = Arc::clone(&flush_result);
    let invoked_clone = Arc::clone(&invoked);
    let worker_slot_clone = Arc::clone(&worker_slot);

    let worker = Arc::new(DebouncedWorker::new(Duration::from_millis(25), move |_val: u32| {
        invoked_clone.store(true, Ordering::SeqCst);
        let w = worker_slot_clone.lock().unwrap().as_ref().unwrap().clone();
        // Re-entrant flush from inside on_flush must not deadlock and must return false
        let res = w.flush();
        *flush_result_clone.lock().unwrap() = Some(res);
        let _ = done_tx.send(());
    }));

    *worker_slot.lock().unwrap() = Some(Arc::clone(&worker));
    worker.schedule(7);

    done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("Re-entrant flush() inside on_flush deadlocked or timed out");

    assert!(invoked.load(Ordering::SeqCst));
    assert_eq!(*flush_result.lock().unwrap(), Some(false));
    worker.shutdown();
}

#[test]
fn test_debouncer_reentrant_shutdown_inside_handler_does_not_deadlock() {
    use kin_lib::DebouncedWorker;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::Duration;

    let (done_tx, done_rx) = mpsc::channel();
    let invoked = Arc::new(AtomicBool::new(false));
    let worker_slot: Arc<Mutex<Option<Arc<DebouncedWorker<u32>>>>> = Arc::new(Mutex::new(None));

    let invoked_clone = Arc::clone(&invoked);
    let worker_slot_clone = Arc::clone(&worker_slot);

    let worker = Arc::new(DebouncedWorker::new(Duration::from_millis(25), move |_val: u32| {
        invoked_clone.store(true, Ordering::SeqCst);
        let w = worker_slot_clone.lock().unwrap().as_ref().unwrap().clone();
        // Re-entrant shutdown from inside worker thread must not self-join deadlock
        w.shutdown();
        let _ = done_tx.send(());
    }));

    *worker_slot.lock().unwrap() = Some(Arc::clone(&worker));
    worker.schedule(99);

    done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("Re-entrant shutdown() inside on_flush self-join deadlocked or timed out");

    assert!(invoked.load(Ordering::SeqCst));
    // Subsequent shutdown is idempotent
    worker.shutdown();
}

#[test]
fn test_debouncer_flush_to_on_flush_shutdown_no_deadlock() {
    use kin_lib::DebouncedWorker;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc, Mutex, Weak};
    use std::time::Duration;

    for iter in 0..300 {
        let (done_tx, done_rx) = mpsc::channel();
        let invoked = Arc::new(AtomicUsize::new(0));
        let worker_slot: Arc<Mutex<Option<Weak<DebouncedWorker<u32>>>>> =
            Arc::new(Mutex::new(None));

        let invoked_clone = Arc::clone(&invoked);
        let worker_slot_clone = Arc::clone(&worker_slot);

        let worker = Arc::new(DebouncedWorker::new(Duration::ZERO, move |_val: u32| {
            invoked_clone.fetch_add(1, Ordering::SeqCst);
            if let Some(w) = worker_slot_clone
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|weak| weak.upgrade())
            {
                w.shutdown();
            }
        }));

        *worker_slot.lock().unwrap() = Some(Arc::downgrade(&worker));

        let w_thread = Arc::clone(&worker);
        let handle = std::thread::spawn(move || {
            w_thread.schedule(1);
            let _ = w_thread.flush();
            let _ = done_tx.send(());
        });

        done_rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap_or_else(|e| {
                panic!(
                    "DebouncedWorker flush()->on_flush()->shutdown() deadlocked at iter {}: {:?}",
                    iter, e
                )
            });
        handle.join().expect("Worker schedule/flush thread panicked");

        let (drop_tx, drop_rx) = mpsc::channel();
        std::thread::spawn(move || {
            drop(worker);
            let _ = drop_tx.send(());
        });
        drop_rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap_or_else(|e| {
                panic!(
                    "DebouncedWorker drop() hung after re-entrant shutdown at iter {}: {:?}",
                    iter, e
                )
            });

        assert_eq!(
            invoked.load(Ordering::SeqCst),
            1,
            "Expected on_flush to run exactly once at iter {}",
            iter
        );
    }
}
