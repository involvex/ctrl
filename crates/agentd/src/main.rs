//! `agentd` CLI — process supervisor + pairing/auth + read-only db check (Plan §11).

use agentd::{
    check_db, db_check_json, parse_db_check_args, parse_run_args, parse_serve_args,
    run_fixture_http, run_hold, run_serve, supervise_run, ServeOpts,
};
use std::env;
use std::io::Write;
use std::process;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

fn usage() -> ! {
    eprintln!(
        "usage:
  agentd run --bin <path> [--arg <arg>]... --health-url <url> [--health-timeout-ms 30000]
  agentd serve [--host 127.0.0.1|0.0.0.0] [--port <n>]
  agentd db check --path <sqlite>
  agentd fixture-http [--port <n>]
  agentd hold

  Default serve host is 127.0.0.1 (or CTRL_AGENTD_HOST).
  LAN bind 0.0.0.0 requires CTRL_GATEWAY_TOKEN.
  db check opens the gateway SQLite file read-only (frozen schema v6).
  Bun ctrl-a remains the production writer."
    );
    process::exit(2);
}

fn install_stop_flag() -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    register_stop_handler(Arc::clone(&stop));
    stop
}

fn register_stop_handler(stop: Arc<AtomicBool>) {
    use std::sync::OnceLock;
    static STOP: OnceLock<Arc<AtomicBool>> = OnceLock::new();
    let _ = STOP.set(stop);

    #[cfg(unix)]
    {
        extern "C" {
            fn signal(sig: i32, handler: usize) -> usize;
        }
        const SIGINT: i32 = 2;
        const SIGTERM: i32 = 15;

        unsafe extern "C" fn handle(_sig: i32) {
            if let Some(s) = STOP.get() {
                s.store(true, Ordering::SeqCst);
            }
        }

        unsafe {
            let ptr = handle as usize;
            signal(SIGINT, ptr);
            signal(SIGTERM, ptr);
        }
    }

    #[cfg(windows)]
    {
        type Handler = unsafe extern "system" fn(u32) -> i32;
        extern "system" {
            fn SetConsoleCtrlHandler(handler: Option<Handler>, add: i32) -> i32;
        }
        unsafe extern "system" fn handler(_ctrl: u32) -> i32 {
            if let Some(s) = STOP.get() {
                s.store(true, Ordering::SeqCst);
            }
            1
        }
        unsafe {
            let _ = SetConsoleCtrlHandler(Some(handler), 1);
        }
    }
}

fn main() {
    let mut argv: Vec<String> = env::args().skip(1).collect();
    if argv.is_empty() {
        usage();
    }
    let cmd = argv.remove(0);
    let stop = install_stop_flag();

    match cmd.as_str() {
        "run" => {
            let opts = match parse_run_args(&argv) {
                Ok(o) => o,
                Err(e) => {
                    eprintln!("[agentd] {e}");
                    usage();
                }
            };
            let code = supervise_run(&opts, &mut std::io::stdout(), stop);
            process::exit(code);
        }
        "serve" => {
            let cli = match parse_serve_args(&argv) {
                Ok(o) => o,
                Err(e) => {
                    eprintln!("[agentd] {e}");
                    usage();
                }
            };
            let opts = ServeOpts {
                host: cli.host,
                port: cli.port,
                token: None,
                bound_out: None,
            };
            if let Err(e) = run_serve(opts, stop) {
                eprintln!("[agentd] serve error: {e}");
                process::exit(1);
            }
        }
        "fixture-http" => {
            let mut port: u16 = 0;
            let mut i = 0;
            while i < argv.len() {
                match argv[i].as_str() {
                    "--port" => {
                        i += 1;
                        port = argv
                            .get(i)
                            .and_then(|s| s.parse().ok())
                            .unwrap_or_else(|| {
                                eprintln!("[agentd] --port requires a u16");
                                process::exit(2);
                            });
                    }
                    other => {
                        eprintln!("[agentd] unknown fixture-http flag: {other}");
                        usage();
                    }
                }
                i += 1;
            }
            if let Err(e) = run_fixture_http(port, stop) {
                eprintln!("[agentd] fixture-http error: {e}");
                process::exit(1);
            }
        }
        "db" => {
            let path = match parse_db_check_args(&argv) {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("[agentd] {e}");
                    usage();
                }
            };
            match check_db(&path) {
                Ok(result) => {
                    let mut out = std::io::stdout();
                    let _ = writeln!(out, "{}", db_check_json(&result));
                }
                Err(e) => {
                    eprintln!("[agentd] {e}");
                    process::exit(1);
                }
            }
        }
        "hold" => {
            run_hold(stop);
        }
        "help" | "-h" | "--help" => usage(),
        other => {
            eprintln!("[agentd] unknown command: {other}");
            usage();
        }
    }
}
