//! The only output to the WebView is a success flag or a fixed error category.
//! Never log, render or return the connection code through a generic IPC command.
use serde_json::{json, Value};

pub fn copy_response(
    result: Result<Value, String>,
    write: impl FnOnce(&str) -> bool,
) -> Value {
    let failure = |kind: &str| json!({"ok": false, "error": {"kind": kind}});
    let response = match result {
        Ok(response) => response,
        Err(error) => return failure(match error.as_str() {
            "not_running" | "not_installed" | "offline" => "offline",
            "unsupported" => "unsupported",
            _ => "unavailable",
        }),
    };
    if response["ok"] != true {
        return failure("unavailable");
    }
    let Some(code) = response["code"].as_str() else {
        return failure("unavailable");
    };
    if !(code.starts_with("aiomne://") || code.starts_with("ws://") || code.starts_with("wss://"))
        || !code.contains("token=")
        || !code.contains("room=")
        || code.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return failure("unavailable");
    }
    if write(code) {
        json!({"ok": true})
    } else {
        failure("clipboard")
    }
}

#[cfg(windows)]
pub fn write(owner: isize, code: &str) -> bool {
    use windows_sys::Win32::Foundation::{GlobalFree, HWND};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    const CF_UNICODETEXT: u32 = 13;
    fn put(format: u32, bytes: &[u16]) -> bool {
        // SAFETY: allocate the exact size of the slice. Windows owns the block
        // only after a successful SetClipboardData. Otherwise we free it here.
        unsafe {
            let mem = GlobalAlloc(GMEM_MOVEABLE, std::mem::size_of_val(bytes));
            if mem.is_null() {
                return false;
            }
            let ptr = GlobalLock(mem).cast::<u16>();
            if !ptr.is_null() {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
                GlobalUnlock(mem);
                if !SetClipboardData(format, mem).is_null() {
                    return true;
                }
            }
            GlobalFree(mem);
            false
        }
    }
    let text: Vec<u16> = code.encode_utf16().chain(Some(0)).collect();
    // Opt out of Windows clipboard history and cross-device clipboard sync.
    let marker: Vec<u16> = "ExcludeClipboardContentFromMonitorProcessing\0".encode_utf16().collect();
    // SAFETY: owner is the invoking window's handle. Both buffers remain alive
    // until copied. Close the clipboard on every successful open.
    unsafe {
        let private_format = RegisterClipboardFormatW(marker.as_ptr());
        if private_format == 0 || owner == 0 {
            return false;
        }
        for _ in 0..6 {
            if OpenClipboard(owner as HWND) != 0 {
                let copied = EmptyClipboard() != 0
                    && put(private_format, &[0, 0])
                    && put(CF_UNICODETEXT, &text);
                CloseClipboard();
                return copied;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_native_writer_receives_the_code() {
        let sample = "aiomne://example.org/base?room=main&token=test-only&e2e=demo-only";
        let result = || Ok(json!({"ok": true, "code": sample}));
        let mut copies = 0;
        assert_eq!(copy_response(result(), |value| {
            copies += 1;
            value == sample
        }), json!({"ok": true}));
        assert_eq!(copies, 1);
        assert_eq!(copy_response(result(), |_| false),
            json!({"ok":false, "error":{"kind":"clipboard"}}));
    }

    #[test]
    fn failures_do_not_write_or_reveal_server_messages() {
        for (response, expected) in [
            (Err("not_running".to_string()), "offline"),
            (Err("unsupported".to_string()), "unsupported"),
            (Err("private details".to_string()), "unavailable"),
            (Ok(json!({"ok":false,"code":"private details"})), "unavailable"),
            (Ok(json!({"ok":true,"code":"aiomne://bad?room=x&token=bad\n"})), "unavailable"),
        ] {
            assert_eq!(copy_response(response, |_| panic!("unexpected write")),
                       json!({"ok":false,"error":{"kind": expected}}));
        }
    }
}
