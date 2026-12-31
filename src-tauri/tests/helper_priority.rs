//! The priority the converter helper really runs at, read from the live process: every thread,
//! including those the OCR engine started after the helper set it.
//!
//! In a file of its own, so no other test's helper is running as a child of this process.
#![cfg(target_os = "linux")]

use monight_lib::markdown_protocol::Limits;
use monight_lib::markdown_rendition::{CancelToken, Control, Converter, Store};
use monight_lib::power::PowerSource;
use std::sync::mpsc;
use std::time::Duration;

struct PluggedIn;
impl PowerSource for PluggedIn {
    fn on_battery(&self) -> bool {
        false
    }
}

/// Nice value and I/O priority class of every thread of the helper.
fn helper_threads() -> Vec<(i32, i32)> {
    let me = std::process::id().to_string();
    // The fields after the command name: state, parent, ... and nice as the 17th.
    let fields = |path: String| -> Option<Vec<String>> {
        let stat = std::fs::read_to_string(path).ok()?;
        let after = stat.rsplit_once(") ")?.1;
        Some(after.split_whitespace().map(str::to_owned).collect())
    };
    let helper = std::fs::read_dir("/proc")
        .unwrap()
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse::<u32>().ok())
        .find(|pid| fields(format!("/proc/{pid}/stat")).is_some_and(|f| f[1] == me))
        .expect("a helper is running");
    std::fs::read_dir(format!("/proc/{helper}/task"))
        .unwrap()
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse::<i32>().ok())
        .filter_map(|thread| {
            let nice = fields(format!("/proc/{helper}/task/{thread}/stat"))?[16]
                .parse()
                .ok()?;
            // SAFETY: ioprio_get takes two integers; 1 is IOPRIO_WHO_PROCESS.
            let io = unsafe { libc::syscall(libc::SYS_ioprio_get, 1, thread) };
            Some((nice, (io >> 13) as i32))
        })
        .collect()
}

/// Runs a conversion that stops for good at page 2, when the engine has read page 1 and so
/// has started its threads, and reads them there.
fn threads_during(automatic: bool) -> Vec<(i32, i32)> {
    let home = tempfile::tempdir().unwrap();
    let scan = std::fs::read(format!(
        "{}/tests/fixtures/ocr/scanned-statement.pdf",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    let converter = Converter::new(env!("CARGO_BIN_EXE_monight-md-helper").into())
        .recognizing()
        .storing_in(Store::open(home.path().join("store")))
        .with_helper_hook("spinAtPage=2");
    let token = CancelToken::default();
    let cancel = token.clone();
    let (first_page, arrived) = mpsc::channel();
    let run = std::thread::spawn(move || {
        let control = Control::new(token).on_progress(move |_| {
            let _ = first_page.send(());
        });
        let _ = if automatic {
            converter.store_automatically(&scan, 50, &PluggedIn, &control)
        } else {
            converter.store_pages(&scan, None, Limits::OCR, &control)
        };
    });
    arrived
        .recv_timeout(Duration::from_secs(300))
        .expect("page 1 is read");
    std::thread::sleep(Duration::from_millis(300));
    let threads = helper_threads();
    cancel.cancel();
    run.join().unwrap();
    threads
}

/// The same for the unasked check behind the Tools command, held just after it starts.
fn threads_during_check() -> Vec<(i32, i32)> {
    let home = tempfile::tempdir().unwrap();
    let scan = std::fs::read(format!(
        "{}/tests/fixtures/ocr/scanned-statement.pdf",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    let converter = Converter::new(env!("CARGO_BIN_EXE_monight-md-helper").into())
        .recognizing()
        .storing_in(Store::open(home.path().join("store")))
        .with_helper_hook("spin");
    let token = CancelToken::default();
    let cancel = token.clone();
    let run = std::thread::spawn(move || {
        let _ = converter.check_missing_pages(&scan, &Control::new(token));
    });
    std::thread::sleep(Duration::from_secs(2));
    let threads = helper_threads();
    cancel.cancel();
    run.join().unwrap();
    threads
}

#[test]
fn unasked_runs_are_low_priority_and_a_readers_is_not() {
    const IDLE: i32 = 3;
    let automatic = threads_during(true);
    // The main thread, the conversion's and at least one of the engine's.
    assert!(automatic.len() >= 3, "{automatic:?}");
    assert!(
        automatic.iter().all(|&(nice, io)| nice == 19 && io == IDLE),
        "{automatic:?}"
    );

    let check = threads_during_check();
    assert!(
        !check.is_empty() && check.iter().all(|&(nice, io)| nice == 19 && io == IDLE),
        "{check:?}"
    );

    // SAFETY: getpriority takes two integers.
    let own = unsafe { libc::getpriority(libc::PRIO_PROCESS, 0) };
    let asked = threads_during(false);
    assert!(
        asked.iter().all(|&(nice, io)| nice == own && io != IDLE),
        "{asked:?}"
    );
}
