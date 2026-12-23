//! Read only the local desktop envelope. The renderer must verify the
//! independent desktop signature before loading any of its contents.
use serde_json::{json, Value};
use std::io::Read;

const MAX_FILE: u64 = 16 * 1024 * 1024;

fn signature(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let data = text.trim_end_matches('=');
    (text.len() <= 100
        && text.len() % 4 == 0
        && !data.is_empty()
        && text.len() - data.len() <= 2
        && data.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/'))
    .then_some(text)
}

fn desktop(raw: &[u8]) -> Option<Value> {
    if raw.len() as u64 > MAX_FILE {
        return None;
    }
    let envelope: Value = serde_json::from_slice(raw).ok()?;
    signature(&envelope["signature"])?;
    let release: Value = serde_json::from_str(envelope["payload"].as_str()?).ok()?;
    if release["format"].as_u64() != Some(1)
        || !release["version"].is_string()
        || !release["agent"].is_string()
        || !release["menu"].is_object()
    {
        return None;
    }
    let payload = release["desktop"]["payload"].as_str()?;
    if payload.is_empty() || payload.len() > 1024 * 1024 {
        return None;
    }
    let sig = signature(&release["desktop"]["signature"])?;
    Some(json!({ "payload": payload, "signature": sig }))
}

pub fn read() -> Option<Value> {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    let path = std::path::PathBuf::from(home).join(".aiomne/updates/active.json");
    let info = std::fs::symlink_metadata(&path).ok()?;
    if !info.is_file() || info.len() > MAX_FILE {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path).ok()?.take(MAX_FILE + 1).read_to_end(&mut bytes).ok()?;
    desktop(&bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn envelope(payload: &str, sig: &str) -> Vec<u8> {
        let release = json!({
            "format": 1, "version": "1.0", "agent": "private", "menu": {},
            "desktop": { "payload": payload, "signature": sig, "ignored": "private" }
        });
        json!({ "payload": release.to_string(), "signature": "YQ==" }).to_string().into_bytes()
    }

    #[test]
    fn only_the_bounded_desktop_fields_are_exposed() {
        assert_eq!(
            desktop(&envelope("client", "Zg==")),
            Some(json!({ "payload": "client", "signature": "Zg==" }))
        );
        assert!(desktop(&envelope("x", "!!")).is_none());
        assert!(desktop(&envelope("x", &"a".repeat(101))).is_none());
        assert!(desktop(&envelope(&"字".repeat(350_000), "YQ==")).is_none());
        assert!(desktop(&[0xff]).is_none());
        assert!(desktop(&vec![0; MAX_FILE as usize + 1]).is_none());
    }
}
