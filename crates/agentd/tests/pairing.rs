//! Integration tests for `agentd serve` pairing + bearer auth (Plan §11 step 2).

use agentd::{run_serve, ServeOpts};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

fn spawn_serve(
    token: Option<String>,
) -> (Arc<AtomicBool>, u16, thread::JoinHandle<Result<(), String>>) {
    spawn_serve_on("127.0.0.1", token)
}

fn spawn_serve_on(
    host: &str,
    token: Option<String>,
) -> (Arc<AtomicBool>, u16, thread::JoinHandle<Result<(), String>>) {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_t = Arc::clone(&stop);
    let port_slot = Arc::new(std::sync::Mutex::new(0u16));
    let port_t = Arc::clone(&port_slot);
    let host = host.to_string();

    let handle = thread::spawn(move || {
        run_serve(
            ServeOpts {
                host,
                port: 0,
                token: Some(token),
                bound_out: Some(port_t),
            },
            stop_t,
        )
    });

    let deadline = Instant::now() + Duration::from_secs(3);
    let port = loop {
        let p = *port_slot.lock().unwrap();
        if p != 0 {
            break p;
        }
        if Instant::now() >= deadline {
            stop.store(true, Ordering::SeqCst);
            let _ = handle.join();
            panic!("serve thread did not bind");
        }
        thread::sleep(Duration::from_millis(10));
    };

    // Wait until accept loop is up.
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if http_raw(
            port,
            "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )
        .map(|r| r.contains("200"))
        .unwrap_or(false)
        {
            break;
        }
        if Instant::now() >= deadline {
            stop.store(true, Ordering::SeqCst);
            let _ = handle.join();
            panic!("timeout waiting for serve /healthz");
        }
        thread::sleep(Duration::from_millis(20));
    }

    (stop, port, handle)
}

fn http_raw(port: u16, request: &str) -> Result<String, String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    stream
        .write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    let _ = stream.read_to_end(&mut buf);
    Ok(String::from_utf8_lossy(&buf).to_string())
}

fn status_line(resp: &str) -> &str {
    resp.lines().next().unwrap_or("")
}

fn body_after_headers(resp: &str) -> &str {
    resp.split("\r\n\r\n").nth(1).unwrap_or("").trim()
}

#[test]
fn open_mode_health_and_pairing() {
    let (stop, port, handle) = spawn_serve(None);

    let health = http_raw(
        port,
        "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("health");
    assert!(status_line(&health).contains("200"), "{health}");
    let hb = body_after_headers(&health);
    assert!(hb.contains("\"ok\":true"), "{hb}");
    assert!(hb.contains("\"service\":\"agentd\""), "{hb}");

    let pairing = http_raw(
        port,
        "GET /api/v1/pairing HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("pairing");
    assert!(status_line(&pairing).contains("200"), "{pairing}");
    let pb = body_after_headers(&pairing);
    assert!(pb.contains("\"required\":false"), "{pb}");
    assert!(pb.contains(&format!("\"port\":{port}")), "{pb}");
    assert!(pb.contains(&format!("http://127.0.0.1:{port}")), "{pb}");
    assert!(pb.contains("\"lastAck\":null"), "{pb}");

    // Unknown route is open → 404, not 401.
    let other = http_raw(
        port,
        "GET /api/v1/workspaces HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("workspaces");
    assert!(status_line(&other).contains("404"), "{other}");

    stop.store(true, Ordering::SeqCst);
    let _ = handle.join();
}

#[test]
fn tokened_mode_401_and_public_pairing() {
    let (stop, port, handle) = spawn_serve(Some("secret-token".into()));

    let denied = http_raw(
        port,
        "GET /api/v1/workspaces HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("denied");
    assert!(status_line(&denied).contains("401"), "{denied}");
    assert!(
        body_after_headers(&denied).contains("unauthorized"),
        "{denied}"
    );

    let with_bearer = http_raw(
        port,
        "GET /api/v1/workspaces HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer secret-token\r\nConnection: close\r\n\r\n",
    )
    .expect("bearer");
    // Authorized but route not implemented → 404.
    assert!(status_line(&with_bearer).contains("404"), "{with_bearer}");

    let with_query = http_raw(
        port,
        "GET /api/v1/workspaces?token=secret-token HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("query token");
    assert!(status_line(&with_query).contains("404"), "{with_query}");

    let pairing = http_raw(
        port,
        "GET /api/v1/pairing HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("pairing public");
    assert!(status_line(&pairing).contains("200"), "{pairing}");
    let pb = body_after_headers(&pairing);
    assert!(pb.contains("\"required\":true"), "{pb}");

    let health = http_raw(
        port,
        "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("health public");
    assert!(status_line(&health).contains("200"), "{health}");

    stop.store(true, Ordering::SeqCst);
    let _ = handle.join();
}

#[test]
fn pairing_ack_then_status_shows_last_ack() {
    let (stop, port, handle) = spawn_serve(None);

    let ack_body = r#"{"label":"contract-phone"}"#;
    let ack_req = format!(
        "POST /api/v1/pairing/ack HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ack_body}",
        ack_body.len()
    );
    let ack = http_raw(port, &ack_req).expect("ack");
    assert!(
        status_line(&ack).contains("200"),
        "expected 200 from ack, got {ack:?}"
    );
    let ab = body_after_headers(&ack);
    assert!(ab.contains("\"ok\":true"), "{ab}");
    assert!(ab.contains("\"label\":\"contract-phone\""), "{ab}");
    assert!(ab.contains("\"at\":"), "{ab}");

    let pairing = http_raw(
        port,
        "GET /api/v1/pairing HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("pairing after ack");
    assert!(status_line(&pairing).contains("200"), "{pairing}");
    let pb = body_after_headers(&pairing);
    assert!(pb.contains("\"label\":\"contract-phone\""), "{pb}");
    assert!(pb.contains("\"at\":"), "{pb}");
    assert!(!pb.contains("\"lastAck\":null"), "{pb}");

    stop.store(true, Ordering::SeqCst);
    let _ = handle.join();
}

#[test]
fn lan_bind_without_token_refused() {
    let stop = Arc::new(AtomicBool::new(false));
    let err = run_serve(
        ServeOpts {
            host: "0.0.0.0".into(),
            port: 0,
            token: Some(None),
            bound_out: None,
        },
        stop,
    )
    .expect_err("LAN without token must fail");
    assert!(
        err.contains("CTRL_GATEWAY_TOKEN") || err.contains("LAN bind"),
        "{err}"
    );
}

#[test]
fn lan_bind_with_token_lists_lan_urls_not_loopback_only() {
    let (stop, port, handle) = spawn_serve_on("0.0.0.0", Some("lan-secret".into()));

    let pairing = http_raw(
        port,
        "GET /api/v1/pairing HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("pairing");
    assert!(status_line(&pairing).contains("200"), "{pairing}");
    let pb = body_after_headers(&pairing);
    assert!(pb.contains("\"required\":true"), "{pb}");
    // LAN mode never advertises loopback-only URL list.
    assert!(
        !pb.contains(&format!("\"urls\":[\"http://127.0.0.1:{port}\"]")),
        "expected LAN urls (or empty), not loopback-only: {pb}"
    );
    assert!(pb.contains("\"urls\":["), "{pb}");

    let denied = http_raw(
        port,
        "GET /api/v1/workspaces HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("denied");
    assert!(status_line(&denied).contains("401"), "{denied}");

    let health = http_raw(
        port,
        "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("health");
    assert!(status_line(&health).contains("200"), "{health}");

    stop.store(true, Ordering::SeqCst);
    let _ = handle.join();
}
