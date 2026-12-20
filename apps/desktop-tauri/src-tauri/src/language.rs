//! A display-only preference, independent of the Agent and its connection.
use std::path::{Path, PathBuf};

pub fn preference_path() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .filter(|home| !home.is_empty())
        .map(|home| PathBuf::from(home).join(".aiomne").join("language.txt"))
}

fn valid(value: &str) -> bool {
    matches!(value, "system" | "zh-CN" | "zh-TW" | "en")
}

pub fn read(file: Option<&Path>) -> String {
    file.and_then(|path| std::fs::read_to_string(path).ok())
        .map(|value| value.trim().to_owned())
        .filter(|value| valid(value))
        .unwrap_or_else(|| "system".into())
}

pub fn write(file: &Path, value: &str) -> Result<(), &'static str> {
    if !valid(value) {
        return Err("invalid_language");
    }
    let dir = file.parent().ok_or("language_save_failed")?;
    std::fs::create_dir_all(dir).map_err(|_| "language_save_failed")?;
    std::fs::write(file, format!("{value}\n")).map_err(|_| "language_save_failed")
}

fn locale_from_tag(tag: &str) -> &'static str {
    let lower = tag.to_ascii_lowercase();
    let mut parts = lower.split(['-', '_']);
    if parts.next() != Some("zh") {
        return "en";
    }
    for part in parts {
        match part {
            "hans" => return "zh-CN",
            "hant" | "tw" | "hk" | "mo" => return "zh-TW",
            _ => {}
        }
    }
    "zh-CN"
}

#[cfg(any(windows, test))]
fn windows_display_language(id: u16) -> Option<&'static str> {
    // LANGID is independent of the region and keyboard layout.
    match id {
        0 => None,
        0x0404 | 0x0c04 | 0x1404 | 0x7c04 => Some("zh-TW"),
        lang if lang & 0x03ff == 0x04 => Some("zh-CN"),
        _ => Some("en"),
    }
}

pub fn resolve(preference: &str, webview_tag: Option<&str>) -> &'static str {
    if valid(preference) && preference != "system" {
        return locale_from_tag(preference);
    }
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetUserDefaultUILanguage() -> u16;
        }
        // SAFETY: the Windows API has no parameters and returns a LANGID by value.
        if let Some(language) = windows_display_language(unsafe { GetUserDefaultUILanguage() }) {
            return language;
        }
    }
    locale_from_tag(webview_tag.unwrap_or("en"))
}

pub fn menu(locale: &str) -> (&'static str, &'static str) {
    match locale {
        "zh-CN" => ("打开 AIOmne", "退出托盘（保留后台连接）"),
        "zh-TW" => ("開啟 AIOmne", "結束選單（保留背景連線）"),
        _ => ("Open AIOmne", "Quit desktop app (keep Agent connected)"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn follows_display_language_instead_of_region() {
        assert_eq!(windows_display_language(0x0804), Some("zh-CN"));
        assert_eq!(windows_display_language(0x1004), Some("zh-CN"));
        for lang in [0x0404, 0x0c04, 0x1404, 0x7c04] {
            assert_eq!(windows_display_language(lang), Some("zh-TW"));
        }
        assert_eq!(windows_display_language(0x0409), Some("en"));
        assert_eq!(windows_display_language(0), None);
        assert_eq!(locale_from_tag("zh-Hans-HK"), "zh-CN");
        assert_eq!(locale_from_tag("zh_Hant"), "zh-TW");
        assert_eq!(locale_from_tag("ja-JP"), "en");
        assert_eq!(resolve("en", Some("zh-CN")), "en");
        assert_eq!(resolve("zh-TW", Some("en")), "zh-TW");
    }

    #[test]
    fn isolated_preference_round_trips_and_rejects_invalid_values() {
        let dir = std::env::temp_dir().join(format!("aiomne-locale-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("language.txt");
        assert_eq!(read(Some(&file)), "system");
        std::fs::write(&file, "bad data").unwrap();
        assert_eq!(read(Some(&file)), "system");
        for v in ["zh-CN", "zh-TW", "en", "system"] {
            write(&file, v).unwrap();
            assert!(write(&file, "bogus").is_err());
            assert_eq!(read(Some(&file)), v);
        }
        std::fs::remove_file(&file).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
