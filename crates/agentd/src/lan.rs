//! LAN IPv4 discovery for pairing URLs (mirrors `packages/ctrl-a/src/lan.ts`).
//!
//! Std-only: Unix `getifaddrs`, Windows `GetAdaptersInfo`.

use std::cmp::Ordering;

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

#[cfg(unix)]
fn collect_iface_ipv4() -> Vec<(String, String)> {
    use std::ffi::CStr;
    use std::net::Ipv4Addr;
    use std::ptr;

    type c_char = std::os::raw::c_char;
    type c_int = std::os::raw::c_int;
    type c_uint = std::os::raw::c_uint;

    #[repr(C)]
    struct IfAddrs {
        ifa_next: *mut IfAddrs,
        ifa_name: *mut c_char,
        ifa_flags: c_uint,
        ifa_addr: *mut SockAddr,
        _ifa_netmask: *mut SockAddr,
        _ifa_ifu: *mut SockAddr,
        _ifa_data: *mut std::ffi::c_void,
    }

    #[repr(C)]
    struct SockAddr {
        // Linux: sa_family at 0. BSD/macOS: sa_len then sa_family.
        // We only read family via helpers below.
        data: [u8; 16],
    }

    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd"
    ))]
    fn family_of(sa: &SockAddr) -> u16 {
        sa.data[1] as u16
    }

    #[cfg(not(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd"
    )))]
    fn family_of(sa: &SockAddr) -> u16 {
        u16::from_ne_bytes([sa.data[0], sa.data[1]])
    }

    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd"
    ))]
    fn ipv4_of(sa: &SockAddr) -> Option<Ipv4Addr> {
        // sockaddr_in: sin_len(1) sin_family(1) sin_port(2) sin_addr(4)
        let octets = [sa.data[4], sa.data[5], sa.data[6], sa.data[7]];
        Some(Ipv4Addr::from(octets))
    }

    #[cfg(not(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd"
    )))]
    fn ipv4_of(sa: &SockAddr) -> Option<Ipv4Addr> {
        // Linux sockaddr_in: sin_family(2) sin_port(2) sin_addr(4)
        let octets = [sa.data[4], sa.data[5], sa.data[6], sa.data[7]];
        Some(Ipv4Addr::from(octets))
    }

    const AF_INET: u16 = 2;

    extern "C" {
        fn getifaddrs(ifap: *mut *mut IfAddrs) -> c_int;
        fn freeifaddrs(ifa: *mut IfAddrs);
    }

    let mut list: *mut IfAddrs = ptr::null_mut();
    let rc = unsafe { getifaddrs(&mut list) };
    if rc != 0 || list.is_null() {
        return Vec::new();
    }

    let mut out = Vec::new();
    let mut cur = list;
    while !cur.is_null() {
        unsafe {
            let node = &*cur;
            if !node.ifa_addr.is_null() && !node.ifa_name.is_null() {
                let sa = &*node.ifa_addr;
                if family_of(sa) == AF_INET {
                    if let Some(ip) = ipv4_of(sa) {
                        let name = CStr::from_ptr(node.ifa_name)
                            .to_string_lossy()
                            .into_owned();
                        out.push((ip.to_string(), name));
                    }
                }
            }
            cur = node.ifa_next;
        }
    }
    unsafe { freeifaddrs(list) };
    out
}

#[cfg(windows)]
fn collect_iface_ipv4() -> Vec<(String, String)> {
    use std::ptr;

    const MAX_ADAPTER_NAME_LENGTH: usize = 256;
    const MAX_ADAPTER_DESCRIPTION_LENGTH: usize = 128;
    const MAX_ADAPTER_ADDRESS_LENGTH: usize = 8;
    const ERROR_BUFFER_OVERFLOW: u32 = 111;
    const ERROR_SUCCESS: u32 = 0;

    #[repr(C)]
    struct IpAddrString {
        next: *mut IpAddrString,
        ip_address: [u8; 16],
        ip_mask: [u8; 16],
        context: u32,
    }

    #[repr(C)]
    struct IpAdapterInfo {
        next: *mut IpAdapterInfo,
        combo_index: u32,
        adapter_name: [u8; MAX_ADAPTER_NAME_LENGTH + 4],
        description: [u8; MAX_ADAPTER_DESCRIPTION_LENGTH + 4],
        address_length: u32,
        address: [u8; MAX_ADAPTER_ADDRESS_LENGTH],
        index: u32,
        type_: u32,
        dhcp_enabled: u32,
        current_ip_address: *mut IpAddrString,
        ip_address_list: IpAddrString,
        gateway_list: IpAddrString,
        dhcp_server: IpAddrString,
        have_wins: i32,
        primary_wins_server: IpAddrString,
        secondary_wins_server: IpAddrString,
        lease_obtained: i64,
        lease_expires: i64,
    }

    #[link(name = "iphlpapi")]
    extern "system" {
        fn GetAdaptersInfo(adapter_info: *mut u8, size_pointer: *mut u32) -> u32;
    }

    unsafe fn cstr_from_fixed(buf: &[u8]) -> String {
        let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        String::from_utf8_lossy(&buf[..end]).into_owned()
    }

    let mut size: u32 = 0;
    let first = unsafe { GetAdaptersInfo(ptr::null_mut(), &mut size) };
    if first != ERROR_BUFFER_OVERFLOW || size == 0 {
        return Vec::new();
    }

    let mut buf = vec![0u8; size as usize];
    let rc = unsafe { GetAdaptersInfo(buf.as_mut_ptr(), &mut size) };
    if rc != ERROR_SUCCESS {
        return Vec::new();
    }

    let mut out = Vec::new();
    let mut cur = buf.as_mut_ptr() as *mut IpAdapterInfo;
    while !cur.is_null() {
        unsafe {
            let adapter = &*cur;
            let name = cstr_from_fixed(&adapter.description);
            let mut ip_node = &adapter.ip_address_list as *const IpAddrString;
            while !ip_node.is_null() {
                let node = &*ip_node;
                let ip = cstr_from_fixed(&node.ip_address);
                if !ip.is_empty() && ip != "0.0.0.0" {
                    out.push((ip, name.clone()));
                }
                ip_node = node.next;
            }
            cur = adapter.next;
        }
    }
    out
}

#[cfg(not(any(unix, windows)))]
fn collect_iface_ipv4() -> Vec<(String, String)> {
    Vec::new()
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
