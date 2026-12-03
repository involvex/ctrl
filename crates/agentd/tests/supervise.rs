//! Integration tests for `agentd run` + `fixture-http`.

use agentd::{supervise_run, RunOpts};
use std::io::{BufRead, BufReader, Read};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

fn agentd_bin() -> String {
    env!("CARGO_BIN_EXE_agentd").to_string()
}

fn spawn_fixture() -> (Child, u16) {
    let mut child = Command::new(agentd_bin())
        .args(["fixture-http"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn fixture-http");
    let stdout = child.stdout.take().expect("fixture stdout");
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .expect("read fixture port");
    let port: u16 = line
        .trim()
        .parse()
        .unwrap_or_else(|_| panic!("invalid fixture port line: {line:?}"));
    thread::spawn(move || {
        let mut sink = String::new();
        let _ = reader.read_to_string(&mut sink);
    });
    (child, port)
}

fn read_status_line(child: &mut Child, timeout: Duration) -> String {
    let stdout = child.stdout.as_mut().expect("run stdout");
    let mut reader = BufReader::new(stdout);
    let deadline = Instant::now() + timeout;
    let mut line = String::new();
    loop {
        if Instant::now() >= deadline {
            panic!("timeout waiting for status JSON");
        }
        line.clear();
        // Blocking read is OK — child writes one line then holds.
        match reader.read_line(&mut line) {
            Ok(0) => {
                thread::sleep(Duration::from_millis(20));
            }
            Ok(_) => {
                let t = line.trim();
                if !t.is_empty() {
                    return t.to_string();
                }
            }
            Err(_) => thread::sleep(Duration::from_millis(20)),
        }
    }
}

#[test]
fn healthy_start_prints_running_json() {
    let (mut fixture, port) = spawn_fixture();
    let health = format!("http://127.0.0.1:{port}/healthz");

    let mut run = Command::new(agentd_bin())
        .args([
            "run",
            "--bin",
            &agentd_bin(),
            "--arg",
            "hold",
            "--health-url",
            &health,
            "--health-timeout-ms",
            "5000",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn run");

    let status = read_status_line(&mut run, Duration::from_secs(8));
    assert!(
        status.contains("\"state\":\"running\""),
        "expected running JSON, got {status}"
    );
    assert!(status.contains("\"pid\":"), "missing pid: {status}");
    assert!(
        status.contains(&format!("\"healthUrl\":\"{health}\"")),
        "missing healthUrl: {status}"
    );

    if let Some(pid) = extract_pid(&status) {
        let _ = force_kill_pid(pid);
    }
    let _ = run.kill();
    let _ = run.wait();
    let _ = fixture.kill();
    let _ = fixture.wait();
}

#[test]
fn health_timeout_prints_failed_json() {
    let health = "http://127.0.0.1:1/healthz";

    let mut run = Command::new(agentd_bin())
        .args([
            "run",
            "--bin",
            &agentd_bin(),
            "--arg",
            "hold",
            "--health-url",
            health,
            "--health-timeout-ms",
            "400",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn run");

    let status = read_status_line(&mut run, Duration::from_secs(5));
    assert!(
        status.contains("\"state\":\"failed\""),
        "expected failed JSON, got {status}"
    );

    let code = run.wait().expect("wait run").code();
    assert_ne!(code, Some(0), "expected non-zero exit");
}

#[test]
fn stop_kills_supervised_child() {
    use std::sync::Mutex;

    let (mut fixture, port) = spawn_fixture();
    let health = format!("http://127.0.0.1:{port}/healthz");

    let stop = Arc::new(AtomicBool::new(false));
    let stop_t = Arc::clone(&stop);
    let buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let buf_t = Arc::clone(&buf);
    let opts = RunOpts {
        bin: agentd_bin(),
        args: vec!["hold".into()],
        health_url: health,
        health_timeout: Duration::from_secs(5),
    };

    struct SharedWriter(Arc<Mutex<Vec<u8>>>);
    impl std::io::Write for SharedWriter {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let handle = thread::spawn(move || {
        let mut out = SharedWriter(buf_t);
        supervise_run(&opts, &mut out, stop_t)
    });

    let deadline = Instant::now() + Duration::from_secs(8);
    let out = loop {
        let snap = String::from_utf8_lossy(&buf.lock().unwrap()).to_string();
        if snap.contains("\"state\":\"running\"") || snap.contains("\"state\":\"failed\"") {
            break snap;
        }
        if Instant::now() >= deadline {
            stop.store(true, Ordering::SeqCst);
            let _ = handle.join();
            let _ = fixture.kill();
            panic!("timeout waiting for status, buf={snap:?}");
        }
        thread::sleep(Duration::from_millis(40));
    };

    assert!(
        out.contains("\"state\":\"running\""),
        "expected running before stop, got {out}"
    );
    let pid = extract_pid(&out).expect("pid in running JSON");

    stop.store(true, Ordering::SeqCst);
    let code = handle.join().expect("supervise thread");
    assert_eq!(code, 0, "expected clean stop after healthy");

    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if !process_alive(pid) {
            break;
        }
        thread::sleep(Duration::from_millis(50));
    }
    assert!(!process_alive(pid), "child pid {pid} still alive after stop");

    let _ = fixture.kill();
    let _ = fixture.wait();
}

fn extract_pid(status: &str) -> Option<u32> {
    let key = "\"pid\":";
    let idx = status.find(key)?;
    let rest = &status[idx + key.len()..];
    let num: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    num.parse().ok()
}

fn force_kill_pid(pid: u32) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/F"])
            .output();
    }
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .status();
    }
}

fn process_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let out = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        match out {
            Ok(o) => {
                let s = String::from_utf8_lossy(&o.stdout);
                s.contains(&pid.to_string())
            }
            Err(_) => false,
        }
    }
    #[cfg(unix)]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
}
