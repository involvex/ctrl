//! Bearer-token auth mirroring `packages/ctrl-a/src/auth.ts` (Plan §11 step 2).
//!
//! Disabled when `CTRL_GATEWAY_TOKEN` is unset or blank after trim.

/// Token from `CTRL_GATEWAY_TOKEN` (trimmed); `None` when open/auth-disabled.
pub fn gateway_token_from_env() -> Option<String> {
    gateway_token_from_map(std::env::vars())
}

/// Same as [`gateway_token_from_env`] but takes an iterator (tests).
pub fn gateway_token_from_map<I, K, V>(vars: I) -> Option<String>
where
    I: IntoIterator<Item = (K, V)>,
    K: AsRef<str>,
    V: AsRef<str>,
{
    for (k, v) in vars {
        if k.as_ref() == "CTRL_GATEWAY_TOKEN" {
            let t = v.as_ref().trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
            return None;
        }
    }
    None
}

/// Paths that stay public even when a gateway token is configured.
pub fn is_public_path(pathname: &str) -> bool {
    pathname == "/healthz"
        || pathname == "/api/v1/pairing"
        || pathname == "/api/v1/pairing/ack"
        || pathname.starts_with("/hooks/v1/")
}

/// Extract bearer from `Authorization: Bearer …` or `token` / `access_token` query.
pub fn extract_request_token(authorization: Option<&str>, query: &str) -> Option<String> {
    if let Some(auth) = authorization {
        let auth = auth.trim();
        if auth.len() >= 7 && auth[..7].eq_ignore_ascii_case("bearer ") {
            let value = auth[7..].trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    query_param(query, "token").or_else(|| query_param(query, "access_token"))
}

fn query_param(query: &str, name: &str) -> Option<String> {
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        if k == name && !v.is_empty() {
            return Some(percent_decode_minimal(v));
        }
    }
    None
}

fn percent_decode_minimal(s: &str) -> String {
    // Enough for tokens (no spaces typical); keep literal on decode failure.
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h = &s[i + 1..i + 3];
            if let Ok(b) = u8::from_str_radix(h, 16) {
                out.push(b as char);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'+' {
            out.push(' ');
        } else {
            out.push(bytes[i] as char);
        }
        i += 1;
    }
    out
}

/// Open when `expected` is `None`; otherwise require matching token.
pub fn is_authorized(
    expected: Option<&str>,
    authorization: Option<&str>,
    query: &str,
) -> bool {
    match expected {
        None => true,
        Some(exp) => extract_request_token(authorization, query).as_deref() == Some(exp),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_from_env_map() {
        assert_eq!(
            gateway_token_from_map([("CTRL_GATEWAY_TOKEN", "  abc  ")]),
            Some("abc".into())
        );
        assert_eq!(gateway_token_from_map([("CTRL_GATEWAY_TOKEN", "  ")]), None);
        assert_eq!(gateway_token_from_map([("OTHER", "x")]), None);
    }

    #[test]
    fn public_paths() {
        assert!(is_public_path("/healthz"));
        assert!(is_public_path("/api/v1/pairing"));
        assert!(is_public_path("/api/v1/pairing/ack"));
        assert!(is_public_path("/hooks/v1/telegram"));
        assert!(!is_public_path("/api/v1/workspaces"));
    }

    #[test]
    fn bearer_and_query() {
        assert_eq!(
            extract_request_token(Some("Bearer secret"), ""),
            Some("secret".into())
        );
        assert_eq!(
            extract_request_token(Some("bearer secret"), ""),
            Some("secret".into())
        );
        assert_eq!(
            extract_request_token(None, "token=abc&x=1"),
            Some("abc".into())
        );
        assert_eq!(
            extract_request_token(None, "access_token=xyz"),
            Some("xyz".into())
        );
        assert!(extract_request_token(None, "").is_none());
    }

    #[test]
    fn authorize_open_and_tokened() {
        assert!(is_authorized(None, None, ""));
        assert!(!is_authorized(Some("t"), None, ""));
        assert!(is_authorized(Some("t"), Some("Bearer t"), ""));
        assert!(is_authorized(Some("t"), None, "token=t"));
        assert!(!is_authorized(Some("t"), Some("Bearer wrong"), ""));
    }
}
