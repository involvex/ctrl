//! Pairing / auth HTTP surface (Plan §11 step 2).
//!
//! Default bind is `127.0.0.1`. Opt-in LAN bind is `0.0.0.0` (requires token).
//! Bun `ctrl-a` remains the production gateway.

use crate::auth::{gateway_token_from_env, is_authorized, is_public_path};
use crate::escape_json;
use crate::lan::{is_lan_bind_host, pairing_urls};
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const PREFIX: &str = "[agentd]";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_HOST: &str = "127.0.0.1";

#[derive(Debug, Clone, Default)]
struct LastAck {
    at: String,
    label: Option<String>,
}

#[derive(Debug, Default)]
struct PairingState {
    last_ack: Option<LastAck>,
}

/// Options for `agentd serve`.
#[derive(Debug, Clone)]
pub struct ServeOpts {
    /// Bind host; default `127.0.0.1`. Use `0.0.0.0` for explicit LAN.
    pub host: String,
    /// Bind port; `0` = ephemeral.
    pub port: u16,
    /// Override token (tests). When `None`, read `CTRL_GATEWAY_TOKEN`.
    pub token: Option<Option<String>>,
    /// When set, store the bound port after listen (tests).
    pub bound_out: Option<Arc<Mutex<u16>>>,
}

impl Default for ServeOpts {
    fn default() -> Self {
        Self {
            host: DEFAULT_HOST.to_string(),
            port: 0,
            token: None,
            bound_out: None,
        }
    }
}

/// Bind, print bound port on stdout, serve until `stop`.
///
/// LAN bind (`0.0.0.0`) requires a gateway token (`CTRL_GATEWAY_TOKEN` or
/// `ServeOpts.token`).
pub fn run_serve(opts: ServeOpts, stop: Arc<AtomicBool>) -> Result<(), String> {
    let host = if opts.host.trim().is_empty() {
        DEFAULT_HOST.to_string()
    } else {
        opts.host.trim().to_string()
    };
    let lan_bound = is_lan_bind_host(&host);

    let expected = match opts.token {
        Some(t) => t,
        None => gateway_token_from_env(),
    };

    if lan_bound && expected.is_none() {
        return Err(
            "LAN bind (0.0.0.0) requires CTRL_GATEWAY_TOKEN (or ServeOpts.token)".into(),
        );
    }

    let listener = TcpListener::bind((host.as_str(), opts.port)).map_err(|e| e.to_string())?;
    listener
        .set_nonblocking(true)
        .map_err(|e| e.to_string())?;
    let bound = listener.local_addr().map_err(|e| e.to_string())?;
    let port = bound.port();
    if let Some(slot) = &opts.bound_out {
        *slot.lock().map_err(|e| e.to_string())? = port;
    }

    eprintln!(
        "{PREFIX} serve {host}:{port} · auth {}",
        if expected.is_some() {
            "token-required"
        } else {
            "open"
        }
    );
    println!("{port}");
    let _ = std::io::stdout().flush();

    let state = Arc::new(Mutex::new(PairingState::default()));

    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let expected = expected.clone();
                let state = Arc::clone(&state);
                let _ = handle_client(&mut stream, port, lan_bound, expected.as_deref(), &state);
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

fn handle_client(
    stream: &mut TcpStream,
    port: u16,
    lan_bound: bool,
    expected: Option<&str>,
    state: &Mutex<PairingState>,
) -> Result<(), String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let raw = read_http_request(stream)?;
    let (method, path, query, authorization, body) = parse_request(&raw)?;

    if !is_public_path(&path) && !is_authorized(expected, authorization.as_deref(), &query) {
        return write_json(stream, 401, r#"{"error":"unauthorized"}"#);
    }

    match (method.as_str(), path.as_str()) {
        ("GET", "/healthz") => {
            let body = format!(
                r#"{{"ok":true,"version":"{}","service":"agentd"}}"#,
                escape_json(VERSION)
            );
            write_json(stream, 200, &body)
        }
        ("GET", "/api/v1/pairing") => {
            let body = pairing_status_json(port, lan_bound, expected.is_some(), state);
            write_json(stream, 200, &body)
        }
        ("POST", "/api/v1/pairing/ack") => {
            let label = extract_json_string_field(&body, "label").and_then(|s| {
                let t = s.trim();
                if t.is_empty() || t.len() > 120 {
                    None
                } else {
                    Some(t.to_string())
                }
            });
            let ack = LastAck {
                at: utc_now_rfc3339(),
                label,
            };
            {
                let mut g = state.lock().map_err(|e| e.to_string())?;
                g.last_ack = Some(ack.clone());
            }
            if let Some(ref label) = ack.label {
                eprintln!("{PREFIX} pairing ack · {label}");
            } else {
                eprintln!("{PREFIX} pairing ack");
            }
            let body = format!(
                r#"{{"ok":true,"lastAck":{}}}"#,
                last_ack_json(&ack)
            );
            write_json(stream, 200, &body)
        }
        ("OPTIONS", _) => write_response(
            stream,
            204,
            "text/plain",
            b"",
            &[
                ("Access-Control-Allow-Origin", "*"),
                (
                    "Access-Control-Allow-Methods",
                    "GET, POST, PATCH, DELETE, OPTIONS",
                ),
                (
                    "Access-Control-Allow-Headers",
                    "Content-Type, Authorization",
                ),
            ],
        ),
        _ => write_json(stream, 404, r#"{"error":"not found"}"#),
    }
}

fn pairing_status_json(
    port: u16,
    lan_bound: bool,
    required: bool,
    state: &Mutex<PairingState>,
) -> String {
    let last = state
        .lock()
        .ok()
        .and_then(|g| g.last_ack.clone())
        .map(|a| last_ack_json(&a))
        .unwrap_or_else(|| "null".to_string());
    let urls = pairing_urls(lan_bound, port);
    let urls_json = urls
        .iter()
        .map(|u| format!("\"{}\"", escape_json(u)))
        .collect::<Vec<_>>()
        .join(",");
    format!(
        r#"{{"required":{},"port":{},"urls":[{}],"lastAck":{}}}"#,
        if required { "true" } else { "false" },
        port,
        urls_json,
        last
    )
}

fn last_ack_json(ack: &LastAck) -> String {
    match &ack.label {
        Some(label) => format!(
            r#"{{"at":"{}","label":"{}"}}"#,
            escape_json(&ack.at),
            escape_json(label)
        ),
        None => format!(r#"{{"at":"{}"}}"#, escape_json(&ack.at)),
    }
}

fn write_json(stream: &mut TcpStream, status: u16, body: &str) -> Result<(), String> {
    write_response(
        stream,
        status,
        "application/json; charset=utf-8",
        body.as_bytes(),
        &[("Access-Control-Allow-Origin", "*")],
    )
}

fn write_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
    extra_headers: &[(&str, &str)],
) -> Result<(), String> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        401 => "Unauthorized",
        404 => "Not Found",
        _ => "Error",
    };
    let mut head = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\n");
    if status != 204 {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    } else {
        head.push_str("Content-Length: 0\r\n");
    }
    head.push_str("Connection: close\r\n");
    for (k, v) in extra_headers {
        head.push_str(k);
        head.push_str(": ");
        head.push_str(v);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .map_err(|e| e.to_string())?;
    if status != 204 && !body.is_empty() {
        stream.write_all(body).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn read_http_request(stream: &mut TcpStream) -> Result<Vec<u8>, String> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 1024];
    loop {
        let n = stream.read(&mut tmp).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(header_end) = find_header_end(&buf) {
            let content_length = parse_content_length(&buf[..header_end]);
            let body_so_far = buf.len() - header_end;
            if body_so_far >= content_length {
                break;
            }
            // Keep reading until Content-Length satisfied.
            while buf.len() - header_end < content_length {
                let n = stream.read(&mut tmp).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&tmp[..n]);
            }
            break;
        }
        if buf.len() > 64 * 1024 {
            return Err("request too large".into());
        }
    }
    if buf.is_empty() {
        return Err("empty request".into());
    }
    Ok(buf)
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| i + 4)
}

fn parse_content_length(headers: &[u8]) -> usize {
    let text = String::from_utf8_lossy(headers);
    for line in text.lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("content-length:") {
            if let Ok(n) = rest.trim().parse::<usize>() {
                return n;
            }
        }
    }
    0
}

fn parse_request(
    raw: &[u8],
) -> Result<(String, String, String, Option<String>, String), String> {
    let text = String::from_utf8_lossy(raw);
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((text.as_ref(), ""));
    let mut lines = head.lines();
    let request_line = lines.next().ok_or("missing request line")?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or("missing method")?.to_string();
    let target = parts.next().ok_or("missing target")?;
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target.to_string(), String::new()),
    };

    let mut authorization: Option<String> = None;
    for line in lines {
        if let Some(rest) = line.split_once(':') {
            if rest.0.eq_ignore_ascii_case("authorization") {
                authorization = Some(rest.1.trim().to_string());
            }
        }
    }

    Ok((method, path, query, authorization, body.to_string()))
}

/// Minimal JSON string field extractor for `{"label":"…"}`.
fn extract_json_string_field(body: &str, field: &str) -> Option<String> {
    let key = format!("\"{field}\"");
    let idx = body.find(&key)?;
    let after = &body[idx + key.len()..];
    let after = after.trim_start();
    let after = after.strip_prefix(':')?.trim_start();
    if after.starts_with("null") {
        return None;
    }
    if !after.starts_with('"') {
        return None;
    }
    let mut out = String::new();
    let mut chars = after[1..].chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => return Some(out),
            '\\' => match chars.next()? {
                '"' => out.push('"'),
                '\\' => out.push('\\'),
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                't' => out.push('\t'),
                'u' => {
                    let mut hex = String::new();
                    for _ in 0..4 {
                        hex.push(chars.next()?);
                    }
                    if let Ok(code) = u32::from_str_radix(&hex, 16) {
                        if let Some(ch) = char::from_u32(code) {
                            out.push(ch);
                        }
                    }
                }
                other => out.push(other),
            },
            c => out.push(c),
        }
    }
    None
}

fn utc_now_rfc3339() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (y, mo, d, h, mi, s) = civil_from_days(secs);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.000Z")
}

/// Convert unix seconds to UTC civil date/time (Howard Hinnant algorithm).
fn civil_from_days(unix_secs: u64) -> (i32, u32, u32, u32, u32, u32) {
    let sod = (unix_secs % 86_400) as u32;
    let h = sod / 3600;
    let mi = (sod % 3600) / 60;
    let s = sod % 60;
    let days = (unix_secs / 86_400) as i64;
    // 1970-01-01 is days since civil epoch 0000-03-01 adjusted:
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let y = (y + if m <= 2 { 1 } else { 0 }) as i32;
    (y, m, d, h, mi, s)
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn extracts_label() {
        assert_eq!(
            extract_json_string_field(r#"{"label":"contract-phone"}"#, "label"),
            Some("contract-phone".into())
        );
        assert_eq!(extract_json_string_field("{}", "label"), None);
        assert_eq!(extract_json_string_field(r#"{"label":null}"#, "label"), None);
    }

    #[test]
    fn rfc3339_shape() {
        let s = utc_now_rfc3339();
        assert!(s.ends_with('Z'), "{s}");
        assert_eq!(s.len(), 24, "{s}");
        assert_eq!(&s[4..5], "-");
        assert_eq!(&s[10..11], "T");
    }
}
