//! LAN IPv4 discovery for pairing URLs (mirrors `packages/ctrl-a/src/lan.ts` scoring).
//!
//! Std-only: discover local IPv4 via UDP connect probes (no raw FFI).

use std::cmp::Ordering;
use std::net::{IpAddr, UdpSocket};

/// Interface names that usually are not phone-reachable Wi‑Fi / Ethernet.
fn demote_iface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("vethernet")
        || lower.contains("hyper-v")
        || lower.contains("docker")
        || lower.contains("wsl")
        || lower.contains("vbox")
        || lower.contains("vmware")
        || lower.contains("virtualbox")
        || lower.contains("tailscale")
        || lower.contains("zerotier")
        || lower.contains("vpn")
        || lower.contains("hamachi")
        || lower.contains("radmin")
        || lower.contains("npcap")
        || lower.contains("loopback")
}

/// Prefer home Wi‑Fi / Ethernet over VPN / Hyper-V / Docker bridges.
pub fn score_lan_entry(ip: &str, iface_name: &str) -> i32 {
    let mut score = 0i32;
    if ip.starts_with("192.168.") {
        score = 300;
    } else if ip.starts_with("10.") {
        score = 200;
    } else if let Some(rest) = ip.strip_prefix("172.") {
        if let Some(octet_s) = rest.split('.').next() {
            if let Ok(octet) = octet_s.parse::<u32>() {
                if (16..=31).contains(&octet) {
                    score = 150;
                }
            }
        }
    }
    if demote_iface(iface_name) {
        score -= 250;
    }
    score
}

fn is_link_local(ip: &str) -> bool {
    ip.starts_with("169.254.")
}

fn is_loopback_ip(ip: &str) -> bool {
    ip == "127.0.0.1" || ip.starts_with("127.")
}

/// Sort scored LAN entries (highest score first, then IP ascending).
pub fn sort_lan_entries(mut scored: Vec<(String, i32)>) -> Vec<String> {
    scored.sort_by(|a, b| match b.1.cmp(&a.1) {
        Ordering::Equal => a.0.cmp(&b.0),
        other => other,
    });
    let mut out = Vec::new();
    for (ip, _) in scored {
        if !out.contains(&ip) {
            out.push(ip);
        }
    }
    out
}

/// IPv4 addresses suitable for LAN clients (excludes loopback / link-local).
pub fn list_lan_addresses() -> Vec<String> {
    let raw = collect_iface_ipv4();
    let scored: Vec<(String, i32)> = raw
        .into_iter()
        .filter(|(ip, _)| !is_loopback_ip(ip) && !is_link_local(ip))
        .map(|(ip, name)| {
            let score = score_lan_entry(&ip, &name);
            (ip, score)
        })
        .collect();
    sort_lan_entries(scored)
}

/// `http://{ip}:{port}` for each LAN address (preference order).
pub fn list_lan_gateway_urls(port: u16) -> Vec<String> {
    list_lan_addresses()
        .into_iter()
        .map(|ip| format!("http://{ip}:{port}"))
        .collect()
}

/// Pairing URL list: loopback-only when not LAN-bound; LAN URLs when bound widely.
pub fn pairing_urls(lan_bound: bool, port: u16) -> Vec<String> {
    if lan_bound {
        list_lan_gateway_urls(port)
    } else {
        vec![format!("http://127.0.0.1:{port}")]
    }
}

/// True when host is the explicit all-interfaces LAN bind.
pub fn is_lan_bind_host(host: &str) -> bool {
    let h = host.trim();
    h == "0.0.0.0" || h.eq_ignore_ascii_case("::")
}

/// Local IPv4 via UDP connect probes (default-route source address).
///
/// Interface names are unavailable without FFI; use a neutral label so demote
/// scoring still applies by IP class only.
fn collect_iface_ipv4() -> Vec<(String, String)> {
    // Private-range + public probes surface the outbound source IP for each path.
    const PROBES: &[&str] = &[
        "192.168.0.1:9",
        "10.0.0.1:9",
        "172.16.0.1:9",
        "1.1.1.1:9",
    ];
    let mut out = Vec::new();
    for dest in PROBES {
        let Ok(sock) = UdpSocket::bind("0.0.0.0:0") else {
            continue;
        };
        if sock.connect(dest).is_err() {
            continue;
        }
        let Ok(local) = sock.local_addr() else {
            continue;
        };
        let IpAddr::V4(v4) = local.ip() else {
            continue;
        };
        if v4.is_loopback() || v4.is_unspecified() || v4.is_link_local() {
            continue;
        }
        let ip = v4.to_string();
        if !out.iter().any(|(existing, _)| existing == &ip) {
            out.push((ip, "route".to_string()));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scores_prefer_home_wifi() {
        assert!(score_lan_entry("192.168.1.10", "Wi-Fi") > score_lan_entry("10.0.0.2", "eth0"));
        assert!(score_lan_entry("10.0.0.2", "eth0") > score_lan_entry("172.20.0.2", "docker0"));
        assert!(
            score_lan_entry("192.168.1.10", "Wi-Fi")
                > score_lan_entry("192.168.1.10", "vEthernet")
        );
    }

    #[test]
    fn sort_orders_by_score_then_ip() {
        let ips = sort_lan_entries(vec![
            ("10.0.0.2".into(), 200),
            ("192.168.1.5".into(), 300),
            ("192.168.1.2".into(), 300),
        ]);
        assert_eq!(
            ips,
            vec![
                "192.168.1.2".to_string(),
                "192.168.1.5".to_string(),
                "10.0.0.2".to_string()
            ]
        );
    }

    #[test]
    fn pairing_urls_loopback_vs_lan() {
        let loopback = pairing_urls(false, 7331);
        assert_eq!(loopback, vec!["http://127.0.0.1:7331".to_string()]);
        let lan = pairing_urls(true, 7331);
        for u in &lan {
            assert!(u.starts_with("http://"), "{u}");
            assert!(u.ends_with(":7331"), "{u}");
            assert!(!u.contains("127.0.0.1"), "{u}");
        }
    }

    #[test]
    fn lan_bind_host_detection() {
        assert!(is_lan_bind_host("0.0.0.0"));
        assert!(is_lan_bind_host("::"));
        assert!(!is_lan_bind_host("127.0.0.1"));
        assert!(!is_lan_bind_host("192.168.1.1"));
    }
}
