//! Process supervisor + pairing/auth HTTP + read-only SQLite check (Plan §11).
//!
//! Process/pairing stay std-only. Storage uses `rusqlite` (bundled).
//! Bun `ctrl-a` remains the production writer.

mod auth;
mod lan;
mod serve;
mod store;

pub use auth::{
    extract_request_token, gateway_token_from_env, gateway_token_from_map, is_authorized,
    is_public_path,
};
pub use lan::{
    is_lan_bind_host, list_lan_addresses, list_lan_gateway_urls, pairing_urls, score_lan_entry,
};
pub use serve::{run_serve, ServeOpts};
pub use store::{
    check_db, db_check_json, parse_db_check_args, DbCheckResult, WorkspaceRow,
    FROZEN_SCHEMA_VERSION,
};

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

const DEFAULT_HEALTH_TIMEOUT_MS: u64 = 30_000;
const HEALTH_POLL_MS: u64 = 100;
const PREFIX: &str = "[agentd]";

/// Parsed `agentd run` options.
#[derive(Debug, Clone)]
pub struct RunOpts {
    pub bin: String,
    pub args: Vec<String>,
    pub health_url: String,
    pub health_timeout: Duration,
}

/// Result of a successful supervise start (health became ready).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningStatus {
    pub pid: u32,
    pub health_url: String,
}

/// Ensure the health URL host is loopback only.
pub fn assert_loopback_health_url(url: &str) -> Result<(String, u16, String), String> {
    let (host, port, path) = parse_http_url(url)?;
    if !is_loopback_host(&host) {
        return Err(format!(
            "health URL host must be loopback (127.0.0.1 / ::1 / localhost), got {host}"
        ));
    }
    Ok((host, port, path))
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().trim_matches(|c| c == '[' || c == ']');
    h.eq_ignore_ascii_case("localhost")
        || h == "127.0.0.1"
        || h == "::1"
        || h.starts_with("127.")
}

/// Parse `http://host:port/path` into (host, port, path). Path always starts with `/`.
pub fn parse_http_url(url: &str) -> Result<(String, u16, String), String> {
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| format!("health URL must start with http://, got {url}"))?;
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        return Err("health URL missing host".into());
    }
    let (host, port) = if let Some(h) = authority.strip_prefix('[') {
        // IPv6 [addr]:port
        let end = h
            .find(']')
            .ok_or_else(|| "invalid IPv6 health URL host".to_string())?;
        let host = h[..end].to_string();
        let after = &h[end + 1..];
        let port = if let Some(p) = after.strip_prefix(':') {
            p.parse::<u16>()
                .map_err(|_| format!("invalid port in health URL: {p}"))?
        } else if after.is_empty() {
            80
        } else {
            return Err("invalid IPv6 health URL".into());
        };
        (host, port)
    } else if let Some((host, port_s)) = authority.rsplit_once(':') {
        let port = port_s
            .parse::<u16>()
            .map_err(|_| format!("invalid port in health URL: {port_s}"))?;
        (host.to_string(), port)
    } else {
        (authority.to_string(), 80)
    };
    let path = if path.is_empty() {
        "/".to_string()
    } else {
        path.to_string()
    };
    Ok((host, port, path))
}

pub fn status_running_json(pid: u32, health_url: &str) -> String {
    // Manual JSON — no serde. Escape only what we emit.
    format!(
        "{{\"state\":\"running\",\"pid\":{pid},\"healthUrl\":\"{}\"}}",
        escape_json(health_url)
    )
}

pub fn status_failed_json(error: &str) -> String {
    format!(
        "{{\"state\":\"failed\",\"error\":\"{}\"}}",
        escape_json(error)
    )
}

pub(crate) fn escape_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// One HTTP/1.1 GET; returns true on 2xx.
pub fn http_get_ok(host: &str, port: u16, path: &str, timeout: Duration) -> bool {
    let addr = match resolve_loopback(host, port) {
        Ok(a) => a,
        Err(_) => return false,
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    let n = match stream.read(&mut buf) {
        Ok(n) if n > 0 => n,
        _ => return false,
    };
    let head = String::from_utf8_lossy(&buf[..n]);
    let line = head.lines().next().unwrap_or("");
    // HTTP/1.x NNN ...
    let mut parts = line.split_whitespace();
    let _proto = parts.next();
    match parts.next() {
        Some(code) => code.as_bytes().first() == Some(&b'2'),
        None => false,
    }
}

fn resolve_loopback(host: &str, port: u16) -> Result<SocketAddr, String> {
    let h = host.trim().trim_matches(|c| c == '[' || c == ']');
    // Prefer explicit loopback to avoid DNS surprises.
    if h.eq_ignore_ascii_case("localhost") || h == "127.0.0.1" || h.starts_with("127.") {
        return Ok(SocketAddr::from(([127, 0, 0, 1], port)));
    }
    if h == "::1" {
        return Ok(SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)));
    }
    let mut addrs = (h, port)
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .filter(|a| a.ip().is_loopback());
    addrs
        .next()
        .ok_or_else(|| format!("no loopback address for {host}"))
}

/// Poll until 2xx or timeout / abort.
pub fn wait_for_health(
    host: &str,
    port: u16,
    path: &str,
    timeout: Duration,
    abort: &AtomicBool,
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    let per_try = Duration::from_millis(200);
    while Instant::now() < deadline {
        if abort.load(Ordering::SeqCst) {
            return Err("aborted while waiting for health".into());
        }
        if http_get_ok(host, port, path, per_try) {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(HEALTH_POLL_MS));
    }
    Err(format!(
        "health timed out after {}ms: http://{host}:{port}{path}",
        timeout.as_millis()
    ))
}

fn pipe_child_output(child: &mut Child, label: &str) {
    if let Some(stdout) = child.stdout.take() {
        let label = label.to_string();
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().flatten() {
                eprintln!("{PREFIX} [{label}:stdout] {line}");
            }
        });
    }
    if let Some(stderr) = child.stderr.take() {
        let label = label.to_string();
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().flatten() {
                eprintln!("{PREFIX} [{label}:stderr] {line}");
            }
        });
    }
}

fn kill_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Spawn child, wait for health, print running JSON to `status_out`, then hold until
/// child exits or `stop` is set. Returns process exit code (0 = clean stop after healthy).
pub fn supervise_run<W: Write>(
    opts: &RunOpts,
    status_out: &mut W,
    stop: Arc<AtomicBool>,
) -> i32 {
    let (host, port, path) = match assert_loopback_health_url(&opts.health_url) {
        Ok(v) => v,
        Err(e) => {
            let _ = writeln!(status_out, "{}", status_failed_json(&e));
            return 2;
        }
    };

    let mut child = match Command::new(&opts.bin)
        .args(&opts.args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("failed to spawn {}: {e}", opts.bin);
            let _ = writeln!(status_out, "{}", status_failed_json(&msg));
            return 1;
        }
    };

    let label = std::path::Path::new(&opts.bin)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("child");
    pipe_child_output(&mut child, label);

    let child_gone = Arc::new(AtomicBool::new(false));
    let child_gone_w = Arc::clone(&child_gone);
    // Poll exit in a lightweight way from the main loop instead of a watcher thread
    // that needs the Child handle — we check try_wait in the loop below.

    let aborted = Arc::new(AtomicBool::new(false));
    let abort_health = Arc::clone(&aborted);

    let health_result = {
        let stop_c = Arc::clone(&stop);
        let child_gone_c = Arc::clone(&child_gone_w);
        let host = host.clone();
        let path = path.clone();
        let timeout = opts.health_timeout;
        thread::spawn(move || {
            let combined = AtomicBool::new(false);
            // Re-check stop / child_gone inside wait via abort flag updates
            let start = Instant::now();
            let per_try = Duration::from_millis(200);
            while start.elapsed() < timeout {
                if stop_c.load(Ordering::SeqCst) || child_gone_c.load(Ordering::SeqCst) {
                    combined.store(true, Ordering::SeqCst);
                    abort_health.store(true, Ordering::SeqCst);
                    return Err("aborted while waiting for health".to_string());
                }
                if http_get_ok(&host, port, &path, per_try) {
                    return Ok(());
                }
                thread::sleep(Duration::from_millis(HEALTH_POLL_MS));
            }
            Err(format!(
                "health timed out after {}ms: http://{host}:{port}{path}",
                timeout.as_millis()
            ))
        })
    };

    // While health is pending, watch for early child exit.
    loop {
        if stop.load(Ordering::SeqCst) {
            aborted.store(true, Ordering::SeqCst);
            kill_child(&mut child);
            let _ = writeln!(
                status_out,
                "{}",
                status_failed_json("stopped before healthy")
            );
            return 1;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                child_gone.store(true, Ordering::SeqCst);
                let msg = format!("exited before healthy: {status}");
                let _ = writeln!(status_out, "{}", status_failed_json(&msg));
                let _ = health_result.join();
                return 1;
            }
            Ok(None) => {}
            Err(e) => {
                child_gone.store(true, Ordering::SeqCst);
                kill_child(&mut child);
                let msg = format!("wait error: {e}");
                let _ = writeln!(status_out, "{}", status_failed_json(&msg));
                let _ = health_result.join();
                return 1;
            }
        }
        if health_result.is_finished() {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }

    match health_result.join() {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            kill_child(&mut child);
            let _ = writeln!(status_out, "{}", status_failed_json(&e));
            return 1;
        }
        Err(_) => {
            kill_child(&mut child);
            let _ = writeln!(
                status_out,
                "{}",
                status_failed_json("health waiter panicked")
            );
            return 1;
        }
    }

    let pid = match child.id() {
        0 => {
            kill_child(&mut child);
            let _ = writeln!(status_out, "{}", status_failed_json("child has no pid"));
            return 1;
        }
        id => id,
    };

    let _ = writeln!(
        status_out,
        "{}",
        status_running_json(pid, &opts.health_url)
    );
    let _ = status_out.flush();

    // Hold until stop or child exit.
    loop {
        if stop.load(Ordering::SeqCst) {
            kill_child(&mut child);
            return 0;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return 0;
                }
                let msg = format!("child exited: {status}");
                // Already printed running; emit failed on stderr for visibility.
                eprintln!("{PREFIX} {}", status_failed_json(&msg));
                return 1;
            }
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(e) => {
                kill_child(&mut child);
                eprintln!("{PREFIX} {}", status_failed_json(&format!("wait error: {e}")));
                return 1;
            }
        }
    }
}

/// Bind `127.0.0.1:port` (0 = ephemeral). Print the bound port to stdout, serve GET /healthz.
pub fn run_fixture_http(port: u16, stop: Arc<AtomicBool>) -> Result<(), String> {
    let listener = TcpListener::bind(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    listener
        .set_nonblocking(true)
        .map_err(|e| e.to_string())?;
    let bound = listener.local_addr().map_err(|e| e.to_string())?;
    println!("{}", bound.port());
    let _ = std::io::stdout().flush();

    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let _ = handle_fixture_client(&mut stream);
                let _ = stream.shutdown(Shutdown::Both);
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(())
}

fn handle_fixture_client(stream: &mut TcpStream) -> Result<(), String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut buf = [0u8; 1024];
    let n = stream.read(&mut buf).unwrap_or(0);
    let req = String::from_utf8_lossy(&buf[..n]);
    let first = req.lines().next().unwrap_or("");
    let ok = first.starts_with("GET /healthz") || first.starts_with("GET /healthz ");
    let body = if ok { "ok" } else { "not found" };
    let code = if ok { "200 OK" } else { "404 Not Found" };
    let resp = format!(
        "HTTP/1.1 {code}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(resp.as_bytes()).map_err(|e| e.to_string())
}

/// Sleep until `stop` is set (test helper child).
pub fn run_hold(stop: Arc<AtomicBool>) {
    while !stop.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(100));
    }
}

/// Parsed `agentd serve` host/port (token always from env unless tests set `ServeOpts.token`).
#[derive(Debug, Clone)]
pub struct ServeCliOpts {
    pub host: String,
    pub port: u16,
}

pub fn parse_serve_args(args: &[String]) -> Result<ServeCliOpts, String> {
    let mut host: Option<String> = None;
    let mut port: u16 = 0;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--host" => {
                i += 1;
                let v = args
                    .get(i)
                    .ok_or("--host requires a value")?
                    .trim()
                    .to_string();
                if v.is_empty() {
                    return Err("--host requires a non-empty value".into());
                }
                if v != "127.0.0.1" && v != "0.0.0.0" {
                    return Err(format!(
                        "unsupported --host {v} (allowed: 127.0.0.1, 0.0.0.0)"
                    ));
                }
                host = Some(v);
            }
            "--port" => {
                i += 1;
                let v = args.get(i).ok_or("--port requires a value")?;
                port = v
                    .parse::<u16>()
                    .map_err(|_| format!("invalid --port: {v}"))?;
            }
            other => return Err(format!("unknown serve flag: {other}")),
        }
        i += 1;
    }

    let host = host
        .or_else(|| {
            std::env::var("CTRL_AGENTD_HOST")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "127.0.0.1".to_string());

    if host != "127.0.0.1" && host != "0.0.0.0" {
        return Err(format!(
            "unsupported CTRL_AGENTD_HOST / host {host} (allowed: 127.0.0.1, 0.0.0.0)"
        ));
    }

    Ok(ServeCliOpts { host, port })
}

pub fn parse_run_args(args: &[String]) -> Result<RunOpts, String> {
    let mut bin: Option<String> = None;
    let mut child_args: Vec<String> = Vec::new();
    let mut health_url: Option<String> = None;
    let mut health_timeout_ms = DEFAULT_HEALTH_TIMEOUT_MS;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--bin" => {
                i += 1;
                bin = Some(
                    args.get(i)
                        .ok_or("--bin requires a value")?
                        .clone(),
                );
            }
            "--arg" => {
                i += 1;
                child_args.push(
                    args.get(i)
                        .ok_or("--arg requires a value")?
                        .clone(),
                );
            }
            "--health-url" => {
                i += 1;
                health_url = Some(
                    args.get(i)
                        .ok_or("--health-url requires a value")?
                        .clone(),
                );
            }
            "--health-timeout-ms" => {
                i += 1;
                let v = args
                    .get(i)
                    .ok_or("--health-timeout-ms requires a value")?;
                health_timeout_ms = v
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --health-timeout-ms: {v}"))?;
            }
            other => return Err(format!("unknown run flag: {other}")),
        }
        i += 1;
    }

    let bin = bin.ok_or("missing required --bin")?;
    let health_url = health_url.ok_or("missing required --health-url")?;
    Ok(RunOpts {
        bin,
        args: child_args,
        health_url,
        health_timeout: Duration::from_millis(health_timeout_ms),
    })
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn rejects_non_loopback_health_url() {
        let err = assert_loopback_health_url("http://8.8.8.8:80/healthz").unwrap_err();
        assert!(err.contains("loopback"), "{err}");
    }

    #[test]
    fn parses_loopback_url() {
        let (h, p, path) = assert_loopback_health_url("http://127.0.0.1:9379/healthz").unwrap();
        assert_eq!(h, "127.0.0.1");
        assert_eq!(p, 9379);
        assert_eq!(path, "/healthz");
    }

    #[test]
    fn running_json_shape() {
        let s = status_running_json(42, "http://127.0.0.1:1/healthz");
        assert!(s.contains("\"state\":\"running\""));
        assert!(s.contains("\"pid\":42"));
        assert!(s.contains("\"healthUrl\":\"http://127.0.0.1:1/healthz\""));
    }

    #[test]
    fn parse_serve_host_and_port() {
        let loopback = parse_serve_args(&[
            "--host".into(),
            "127.0.0.1".into(),
            "--port".into(),
            "0".into(),
        ])
        .unwrap();
        assert_eq!(loopback.host, "127.0.0.1");
        assert_eq!(loopback.port, 0);

        let lan = parse_serve_args(&[
            "--host".into(),
            "0.0.0.0".into(),
            "--port".into(),
            "7331".into(),
        ])
        .unwrap();
        assert_eq!(lan.host, "0.0.0.0");
        assert_eq!(lan.port, 7331);

        let err = parse_serve_args(&["--host".into(), "192.168.1.1".into()]).unwrap_err();
        assert!(err.contains("unsupported"), "{err}");
    }
}
