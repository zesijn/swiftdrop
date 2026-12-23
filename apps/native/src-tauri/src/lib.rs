use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, Manager};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeEnvInfo {
    platform: String,
    hostname: String,
    download_dir: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ResolvedSaveTarget {
    temp_path: String,
    final_path: String,
    existing_size: u64,
}

fn current_platform() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(target_os = "android")]
    {
        "android"
    }
    #[cfg(target_os = "ios")]
    {
        "ios"
    }
    #[cfg(not(any(
        target_os = "macos",
        target_os = "windows",
        target_os = "android",
        target_os = "ios"
    )))]
    {
        "linux"
    }
}

fn get_download_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| format!("无法获取系统下载目录: {e}"))?;

    let target = base.join("SwiftDrop");
    fs::create_dir_all(&target).map_err(|e| format!("无法创建下载目录: {e}"))?;
    Ok(target)
}

fn sanitize_relative_path(relative_path: &str) -> PathBuf {
    let mut clean = PathBuf::new();
    let normalized = relative_path.replace('\\', "/");
    for comp in Path::new(&normalized).components() {
        if let Component::Normal(part) = comp {
            let s = part.to_string_lossy();
            let trimmed = s.trim();
            if !trimmed.is_empty() && trimmed != "." && trimmed != ".." {
                clean.push(trimmed);
            }
        }
    }
    if clean.as_os_str().is_empty() {
        clean.push("received_file");
    }
    clean
}

fn ensure_within_download_root(app: &AppHandle, path_str: &str) -> Result<PathBuf, String> {
    let root = get_download_root(app)?;
    let candidate = PathBuf::from(path_str);
    // Ensure candidate is inside our SwiftDrop download root
    if !candidate.starts_with(&root) {
        return Err("拒绝访问下载目录之外的路径".to_string());
    }
    Ok(candidate)
}

fn deduplicate_final_path(path: PathBuf) -> PathBuf {
    if !path.exists() {
        return path;
    }
    let parent = path.parent().map(Path::to_path_buf).unwrap_or_default();
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let ext = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();

    for idx in 1..10_000 {
        let next = parent.join(format!("{stem} ({idx}){ext}"));
        if !next.exists() {
            return next;
        }
    }
    path
}

fn detect_hostname() -> String {
    if let Ok(name) = std::env::var("COMPUTERNAME") {
        if !name.trim().is_empty() {
            return name.trim().to_string();
        }
    }
    if let Ok(name) = std::env::var("HOSTNAME") {
        if !name.trim().is_empty() {
            return name.trim().to_string();
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("scutil")
            .args(["--get", "ComputerName"])
            .output()
        {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !s.is_empty() {
                    return s;
                }
            }
        }
    }
    match current_platform() {
        "macos" => "Mac".to_string(),
        "windows" => "Windows 电脑".to_string(),
        "android" => "Android 手机".to_string(),
        "ios" => "iPhone / iPad".to_string(),
        _ => "SwiftDrop 设备".to_string(),
    }
}

#[tauri::command]
fn get_native_env(app: AppHandle) -> Result<NativeEnvInfo, String> {
    let dir = get_download_root(&app)?;
    Ok(NativeEnvInfo {
        platform: current_platform().to_string(),
        hostname: detect_hostname(),
        download_dir: dir.to_string_lossy().to_string(),
    })
}

#[tauri::command]
fn native_resolve_save_path(
    app: AppHandle,
    relative_path: String,
    temp_token: String,
) -> Result<ResolvedSaveTarget, String> {
    let root = get_download_root(&app)?;
    let safe_rel = sanitize_relative_path(&relative_path);
    let final_path = root.join(&safe_rel);
    if let Some(parent) = final_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建目标子目录: {e}"))?;
    }

    let safe_token: String = temp_token
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(64)
        .collect();
    let part_name = if safe_token.is_empty() {
        format!(
            ".swiftdrop_{}.part",
            final_path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "file".to_string())
        )
    } else {
        format!(".swiftdrop_{safe_token}.part")
    };

    let temp_path = root.join(part_name);
    let existing_size = fs::metadata(&temp_path).map(|m| m.len()).unwrap_or(0);

    Ok(ResolvedSaveTarget {
        temp_path: temp_path.to_string_lossy().to_string(),
        final_path: final_path.to_string_lossy().to_string(),
        existing_size,
    })
}

#[tauri::command]
fn native_write_chunk(
    app: AppHandle,
    temp_path: String,
    offset: u64,
    data_b64: String,
) -> Result<(), String> {
    let path = ensure_within_download_root(&app, &temp_path)?;
    let bytes = BASE64
        .decode(data_b64.as_bytes())
        .map_err(|e| format!("分片解码失败: {e}"))?;

    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .open(&path)
        .map_err(|e| format!("打开临时文件失败: {e}"))?;

    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("文件定位失败: {e}"))?;
    file.write_all(&bytes)
        .map_err(|e| format!("写入磁盘失败: {e}"))?;
    Ok(())
}

#[tauri::command]
fn native_read_slice(
    app: AppHandle,
    temp_path: String,
    start: u64,
    end: u64,
) -> Result<String, String> {
    let path = ensure_within_download_root(&app, &temp_path)?;
    if end <= start {
        return Ok(String::new());
    }
    let len = (end - start) as usize;
    let mut file = OpenOptions::new()
        .read(true)
        .open(&path)
        .map_err(|e| format!("读取断点文件失败: {e}"))?;

    file.seek(SeekFrom::Start(start))
        .map_err(|e| format!("断点定位失败: {e}"))?;

    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf)
        .map_err(|e| format!("读取断点数据失败: {e}"))?;

    Ok(BASE64.encode(&buf))
}

#[tauri::command]
fn native_finalize_file(
    app: AppHandle,
    temp_path: String,
    final_path: String,
) -> Result<String, String> {
    let src = ensure_within_download_root(&app, &temp_path)?;
    let dst = deduplicate_final_path(ensure_within_download_root(&app, &final_path)?);
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    fs::rename(&src, &dst).map_err(|e| format!("落盘重命名失败: {e}"))?;
    Ok(dst.to_string_lossy().to_string())
}

#[tauri::command]
fn native_remove_file(app: AppHandle, path: String) -> Result<(), String> {
    let target = ensure_within_download_root(&app, &path)?;
    if target.exists() {
        fs::remove_file(&target).map_err(|e| format!("删除临时文件失败: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn open_download_folder(app: AppHandle) -> Result<(), String> {
    let dir = get_download_root(&app)?;
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("无法打开 Finder: {e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("无法打开资源管理器: {e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("无法打开文件管理器: {e}"))?;
        return Ok(());
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = dir;
        Ok(())
    }
}

#[cfg(desktop)]
fn setup_desktop_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show_item = MenuItem::with_id(app, "show", "打开 SwiftDrop 闪传", true, None::<&str>)?;
    let folder_item = MenuItem::with_id(app, "downloads", "打开接收文件夹", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &folder_item, &quit_item])?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("SwiftDrop 闪传")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
            "downloads" => {
                let _ = open_download_folder(app.clone());
            }
            "quit" => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let _ = builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            #[cfg(desktop)]
            {
                let _ = setup_desktop_tray(app);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_native_env,
            native_resolve_save_path,
            native_write_chunk,
            native_read_slice,
            native_finalize_file,
            native_remove_file,
            open_download_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SwiftDrop native application");
}
