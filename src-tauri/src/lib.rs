//! Native side of Markdownz: reading and watching files, persisting state and
//! routing "open this file" requests (command line, second instance, macOS
//! file associations) to the single viewer window.

mod plugins;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

#[derive(Serialize)]
struct Doc {
    path: String,
    content: String,
}

/// Files requested before the frontend was ready to receive events.
#[derive(Default)]
struct Pending {
    ready: bool,
    files: Vec<String>,
}

/// Watches parent directories (not the files) so atomic "write temp + rename"
/// saves done by most editors are still noticed.
struct DocWatcher {
    watcher: Mutex<Option<RecommendedWatcher>>,
    dirs: Mutex<HashSet<PathBuf>>,
    files: Arc<Mutex<HashSet<String>>>,
}

fn path_key(path: &Path) -> String {
    let s = path.to_string_lossy();
    if cfg!(any(windows, target_os = "macos")) {
        s.to_lowercase()
    } else {
        s.into_owned()
    }
}

#[tauri::command]
fn read_doc(path: String) -> Result<Doc, String> {
    let canonical = dunce::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
    let bytes = std::fs::read(&canonical).map_err(|e| format!("{path}: {e}"))?;
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    Ok(Doc {
        path: canonical.to_string_lossy().into_owned(),
        content: String::from_utf8_lossy(bytes).into_owned(),
    })
}

/// Writes a new version of an open document, but only while the file still has
/// the content the app read (`expected`): changes made meanwhile in an editor are
/// never overwritten. Used to move orientation markers; the frontend makes sure
/// that only marker lines differ. A byte order mark is kept.
#[tauri::command]
fn edit_doc(path: String, expected: String, content: String, state: State<'_, DocWatcher>) -> Result<(), String> {
    let canonical = dunce::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
    if !state.files.lock().unwrap().iter().any(|f| *f == path_key(&canonical)) {
        return Err(format!("{path}: not an open document"));
    }
    let bytes = std::fs::read(&canonical).map_err(|e| format!("{path}: {e}"))?;
    let bom = bytes.starts_with(b"\xEF\xBB\xBF");
    let current = std::str::from_utf8(if bom { &bytes[3..] } else { &bytes }).map_err(|_| format!("{path}: not UTF-8 text"))?;
    if current != expected {
        return Err("the file was changed meanwhile; it is reloaded, try again".into());
    }
    let mut out = Vec::with_capacity(content.len() + 3);
    if bom {
        out.extend_from_slice(b"\xEF\xBB\xBF");
    }
    out.extend_from_slice(content.as_bytes());
    std::fs::write(&canonical, out).map_err(|e| format!("{path}: {e}"))
}

/// Canonical path of an existing file.
#[tauri::command]
fn resolve_path(path: String) -> Result<String, String> {
    let canonical = dunce::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
    if !canonical.is_file() {
        return Err(format!("{path}: not a file"));
    }
    Ok(canonical.to_string_lossy().into_owned())
}

/// Raw file content (PDF and other binary formats), sent as an ArrayBuffer.
#[tauri::command]
fn read_binary(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Opens `path` in another application: `program` with `args` ("{file}" is
/// replaced by the path, which is appended when there is no placeholder), or
/// the system "choose an application" dialog when `program` is None.
#[tauri::command]
async fn open_with(path: String, program: Option<String>, args: Option<Vec<String>>) -> Result<(), String> {
    let file = dunce::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
    if !file.is_file() {
        return Err(format!("{path}: not a file"));
    }
    match program {
        Some(program) => {
            let file = file.to_string_lossy().into_owned();
            let mut args = args.unwrap_or_default();
            if !args.iter().any(|a| a.contains("{file}")) {
                args.push("{file}".into());
            }
            std::process::Command::new(&program)
                .args(args.iter().map(|a| a.replace("{file}", &file)))
                .spawn()
                .map(|_| ())
                .map_err(|e| format!("{program}: {e}"))
        }
        None => choose_application(&file).await,
    }
}

/// An application the system recommends for a file ("Open with" in the file manager).
#[derive(serde::Serialize)]
struct AssocApp {
    /// What `open_with_app` takes back: the shell's name of the handler.
    id: String,
    name: String,
}

/// Applications the system recommends for `path`, without Markdownz itself
/// (Windows; elsewhere the system chooser lists them).
#[tauri::command]
async fn open_with_apps(path: String) -> Result<Vec<AssocApp>, String> {
    #[cfg(windows)]
    {
        let file = dunce::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
        let own = std::env::current_exe().ok().and_then(|p| dunce::canonicalize(p).ok());
        tauri::async_runtime::spawn_blocking(move || assoc::apps(&file, own.as_deref()))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Ok(Vec::new())
    }
}

/// Opens `path` in an application from `open_with_apps`.
#[tauri::command]
async fn open_with_app(path: String, id: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        let file = dunce::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
        if !file.is_file() {
            return Err(format!("{path}: not a file"));
        }
        tauri::async_runtime::spawn_blocking(move || assoc::open(&file, &id))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (path, id);
        Err("not supported on this platform".into())
    }
}

#[cfg(windows)]
mod assoc {
    //! The shell's association handlers: the apps of Explorer's "Open with" submenu.
    use super::AssocApp;
    use std::path::Path;
    use windows::core::{HSTRING, PWSTR};
    use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, IDataObject, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{IAssocHandler, IShellItem, SHAssocEnumHandlers, SHCreateItemFromParsingName, ASSOC_FILTER_RECOMMENDED, BHID_DataObject};

    /// COM for the current (blocking pool) thread, for as long as the guard lives.
    struct Com;
    impl Com {
        fn init() -> Result<Self, String> {
            unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.ok().map_err(|e| e.to_string())?;
            Ok(Com)
        }
    }
    impl Drop for Com {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    fn take(p: PWSTR) -> String {
        let s = unsafe { p.to_string() }.unwrap_or_default();
        unsafe { CoTaskMemFree(Some(p.0 as _)) };
        s
    }

    fn handlers(file: &Path) -> Result<Vec<(String, String, IAssocHandler)>, String> {
        let ext = file.extension().map(|e| format!(".{}", e.to_string_lossy())).ok_or("the file has no extension")?;
        let list = unsafe { SHAssocEnumHandlers(&HSTRING::from(ext), ASSOC_FILTER_RECOMMENDED) }.map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        loop {
            let mut one = [None];
            let mut fetched = 0;
            if unsafe { list.Next(&mut one, Some(&mut fetched)) }.is_err() || fetched == 0 {
                break;
            }
            let Some(handler) = one[0].take() else { break };
            let id = unsafe { handler.GetName() }.map(take).unwrap_or_default();
            let name = unsafe { handler.GetUIName() }.map(take).unwrap_or_default();
            if !id.is_empty() && !name.is_empty() {
                out.push((id, name, handler));
            }
        }
        Ok(out)
    }

    /// The program file name of a handler, lower case ("excel.exe").
    fn program(id: &str) -> String {
        Path::new(id).file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default()
    }

    /// The "File description" of a program's version information ("Foxit PDF Reader").
    pub fn description(program: &Path) -> Option<String> {
        use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
        let path = HSTRING::from(program.as_os_str());
        let size = unsafe { GetFileVersionInfoSizeW(&path, None) };
        if size == 0 {
            return None;
        }
        let mut info = vec![0u8; size as usize];
        unsafe { GetFileVersionInfoW(&path, None, size, info.as_mut_ptr().cast()) }.ok()?;
        let query = |key: &HSTRING| {
            let mut ptr = std::ptr::null_mut();
            let mut len = 0u32;
            let found = unsafe { VerQueryValueW(info.as_ptr().cast(), key, &mut ptr, &mut len) }.as_bool();
            (found && !ptr.is_null() && len > 0).then_some((ptr, len))
        };
        // The first language of the file, then its English (US) and neutral blocks.
        let mut blocks = Vec::new();
        if let Some((ptr, len)) = query(&HSTRING::from(r"\VarFileInfo\Translation")) {
            if len >= 4 {
                let pair = unsafe { std::slice::from_raw_parts(ptr as *const u16, 2) };
                blocks.push(format!("{:04x}{:04x}", pair[0], pair[1]));
            }
        }
        blocks.extend(["040904b0", "040904e4", "000004b0"].map(String::from));
        blocks.iter().find_map(|block| {
            let (ptr, len) = query(&HSTRING::from(format!(r"\StringFileInfo\{block}\FileDescription")))?;
            let text = unsafe { std::slice::from_raw_parts(ptr as *const u16, len as usize) };
            let text = String::from_utf16_lossy(text).trim_end_matches('\0').trim().to_string();
            (!text.is_empty()).then_some(text)
        })
    }

    /// Without `own` (Markdownz, installed or not) and programs no longer there. A name that is only the
    /// program's path (some apps register no display name) becomes the program's
    /// file description, or else its file name.
    pub fn apps(file: &Path, own: Option<&Path>) -> Result<Vec<AssocApp>, String> {
        let _com = Com::init()?;
        let own = own.map(|p| program(&p.to_string_lossy()));
        Ok(handlers(file)?
            .into_iter()
            .filter(|(id, _, _)| own.as_deref() != Some(program(id).as_str()))
            // Uninstalled programs can stay registered; Store apps have no path.
            .filter(|(id, _, _)| !Path::new(id).is_absolute() || Path::new(id).exists())
            .map(|(id, name, _)| {
                let name = if name.eq_ignore_ascii_case(&id) {
                    description(Path::new(&id))
                        .or_else(|| Path::new(&id).file_stem().map(|s| s.to_string_lossy().into_owned()))
                        .unwrap_or(name)
                } else {
                    name
                };
                AssocApp { id, name }
            })
            .collect())
    }

    pub fn open(file: &Path, id: &str) -> Result<(), String> {
        let _com = Com::init()?;
        let (_, _, handler) = handlers(file)?.into_iter().find(|(h, _, _)| h == id).ok_or("the application is no longer registered for this file type")?;
        let item: IShellItem = unsafe { SHCreateItemFromParsingName(&HSTRING::from(file.as_os_str()), None) }.map_err(|e| e.to_string())?;
        let data: IDataObject = unsafe { item.BindToHandler(None, &BHID_DataObject) }.map_err(|e| e.to_string())?;
        unsafe { handler.Invoke(&data) }.map_err(|e| e.to_string())
    }
}

/// A web browser installed on this computer.
#[derive(serde::Serialize, Clone, PartialEq, Debug)]
struct Browser {
    /// The browser's program; what `open_url` takes back.
    id: String,
    name: String,
}

/// The web browsers installed on this computer (Windows; elsewhere none, and
/// links open in the default browser).
#[tauri::command]
async fn browsers() -> Vec<Browser> {
    tauri::async_runtime::spawn_blocking(installed_browsers).await.unwrap_or_default()
}

#[cfg(windows)]
fn installed_browsers() -> Vec<Browser> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;
    let mut out: Vec<Browser> = Vec::new();
    for (root, path) in [
        (HKEY_CURRENT_USER, r"SOFTWARE\Clients\StartMenuInternet"),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\Clients\StartMenuInternet"),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Clients\StartMenuInternet"),
    ] {
        let Ok(clients) = RegKey::predef(root).open_subkey(path) else { continue };
        for key in clients.enum_keys().flatten() {
            let Ok(client) = clients.open_subkey(&key) else { continue };
            let name: String = client.get_value("").unwrap_or_else(|_| key.clone());
            let Ok(command) = client.open_subkey(r"shell\open\command").and_then(|c| c.get_value::<String, _>("")) else { continue };
            let Some(program) = command_program(&command) else { continue };
            if !Path::new(&program).is_file() || out.iter().any(|b| b.id.eq_ignore_ascii_case(&program)) {
                continue;
            }
            out.push(Browser { id: program, name });
        }
    }
    out.sort_by_key(|b| b.name.to_lowercase());
    out
}

#[cfg(not(windows))]
fn installed_browsers() -> Vec<Browser> {
    Vec::new()
}

/// The program of a registered command line: `"C:\x\chrome.exe" --flag` or `C:\x\firefox.exe`.
fn command_program(command: &str) -> Option<String> {
    let command = command.trim();
    let program = match command.strip_prefix('"') {
        Some(rest) => rest.split('"').next()?,
        None => {
            let end = command.to_ascii_lowercase().find(".exe").map(|i| i + 4).unwrap_or(command.len());
            &command[..end]
        }
    };
    (!program.is_empty()).then(|| program.to_string())
}

/// Opens a web link (http, https or mailto) in the default browser or mail
/// program, or in `browser`, which must be one of `browsers()`. Other
/// addresses are refused, so a link can never start a program.
#[tauri::command]
async fn open_url(app: AppHandle, url: String, browser: Option<String>) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let parsed = tauri::Url::parse(&url).map_err(|e| format!("{url}: {e}"))?;
    let scheme = parsed.scheme().to_string();
    if !matches!(scheme.as_str(), "http" | "https" | "mailto") {
        return Err(format!("links of the kind {scheme}: are not opened"));
    }
    match browser {
        Some(program) if scheme != "mailto" => {
            let known = tauri::async_runtime::spawn_blocking(installed_browsers)
                .await
                .unwrap_or_default()
                .into_iter()
                .any(|b| b.id.eq_ignore_ascii_case(&program));
            if !known {
                return Err(format!("{program} is not an installed browser"));
            }
            std::process::Command::new(&program).arg(parsed.as_str()).spawn().map(|_| ()).map_err(|e| format!("{program}: {e}"))
        }
        _ => app.opener().open_url(parsed.as_str(), None::<&str>).map_err(|e| e.to_string()),
    }
}

/// Opens a directory in the default file manager. Only existing directories are
/// accepted, so this can never launch a program.
#[tauri::command]
fn open_folder(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = dunce::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
    if !dir.is_dir() {
        return Err(format!("{path}: not a folder"));
    }
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// Puts the file itself on the clipboard (as the file manager's Copy does), so it
/// can be pasted into a folder or attached to an e-mail.
#[tauri::command]
fn copy_file(path: String) -> Result<(), String> {
    let file = dunce::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
    if !file.is_file() {
        return Err(format!("{path}: not a file"));
    }
    copy_file_to_clipboard(&file)
}

#[cfg(windows)]
fn copy_file_to_clipboard(file: &Path) -> Result<(), String> {
    let file = file.to_string_lossy();
    let _open = clipboard_win::Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
    clipboard_win::raw::set_file_list(&[file.as_ref()]).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn copy_file_to_clipboard(file: &Path) -> Result<(), String> {
    // NSPasteboard with a file URL, through AppleScriptObjC; the path is passed as an argument.
    let script = r#"use framework "AppKit"
on run argv
  set board to current application's NSPasteboard's generalPasteboard()
  board's clearContents()
  board's writeObjects:{current application's NSURL's fileURLWithPath:(item 1 of argv)}
end run"#;
    let status = std::process::Command::new("osascript")
        .arg("-e")
        .arg(script)
        .arg(file)
        .status()
        .map_err(|e| format!("osascript: {e}"))?;
    if status.success() { Ok(()) } else { Err(format!("osascript: {status}")) }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn copy_file_to_clipboard(_file: &Path) -> Result<(), String> {
    Err("not supported on this platform".into())
}

/// "self" when the updater can install new versions in place, "manual" when the
/// package is managed elsewhere (Flatpak, .deb, .rpm: only AppImage self-updates on Linux).
#[tauri::command]
fn update_mode() -> &'static str {
    if cfg!(target_os = "linux") && (std::env::var_os("FLATPAK_ID").is_some() || std::env::var_os("APPIMAGE").is_none()) {
        "manual"
    } else {
        "self"
    }
}

#[cfg(windows)]
async fn choose_application(file: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // The shell's "How do you want to open this file?" dialog. OpenAs_RunDLL takes
    // the rest of the command line as the path, so it must not be quoted.
    std::process::Command::new("rundll32.exe")
        .raw_arg("shell32.dll,OpenAs_RunDLL")
        .raw_arg(file)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
async fn choose_application(file: &Path) -> Result<(), String> {
    use std::os::fd::AsFd;
    let handle = std::fs::File::open(file).map_err(|e| e.to_string())?;
    ashpd::desktop::open_uri::OpenFileRequest::default()
        .ask(true)
        .send_file(&handle.as_fd())
        .await
        .map(|_| ())
        .map_err(|e| format!("xdg-desktop-portal: {e}"))
}

#[cfg(not(any(windows, target_os = "linux")))]
async fn choose_application(_file: &Path) -> Result<(), String> {
    // macOS has no system chooser; the frontend lets the user pick an app bundle instead.
    Err("not supported on this platform".into())
}

#[tauri::command]
fn watch_docs(paths: Vec<String>, state: State<'_, DocWatcher>) -> Result<(), String> {
    let files: Vec<PathBuf> = paths.iter().map(PathBuf::from).collect();
    let wanted: HashSet<PathBuf> = files
        .iter()
        .filter_map(|p| p.parent().map(Path::to_path_buf))
        .collect();

    *state.files.lock().unwrap() = files.iter().map(|p| path_key(p)).collect();

    let mut guard = state.watcher.lock().unwrap();
    let Some(watcher) = guard.as_mut() else {
        return Ok(());
    };
    let mut dirs = state.dirs.lock().unwrap();
    for dir in dirs.difference(&wanted) {
        let _ = watcher.unwatch(dir);
    }
    for dir in wanted.difference(&dirs.clone()) {
        if let Err(e) = watcher.watch(dir, RecursiveMode::NonRecursive) {
            eprintln!("cannot watch {}: {e}", dir.display());
        }
    }
    *dirs = wanted;
    Ok(())
}

fn state_file(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(format!("invalid state name {name:?}"));
    }
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{name}.json")))
}

#[tauri::command]
fn load_state(app: AppHandle, name: String) -> Result<Option<String>, String> {
    let file = state_file(&app, &name)?;
    match std::fs::read_to_string(file) {
        Ok(data) => Ok(Some(data)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn save_state(app: AppHandle, name: String, data: String) -> Result<(), String> {
    let file = state_file(&app, &name)?;
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, data).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &file).map_err(|e| e.to_string())
}

/// Directory of the view settings of documents (one readable JSON file per document).
fn views_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?.join("views");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn view_file(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    let valid = name.ends_with(".json")
        && name.len() <= 200
        && !name.starts_with('.')
        && name.chars().all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' '));
    if !valid {
        return Err(format!("invalid view settings name {name:?}"));
    }
    Ok(views_dir(app)?.join(name))
}

/// Contents of all view settings files.
#[tauri::command]
fn view_list(app: AppHandle) -> Result<Vec<String>, String> {
    let dir = views_dir(&app)?;
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        if path.extension().is_some_and(|e| e == "json") {
            if let Ok(data) = std::fs::read_to_string(&path) {
                out.push(data);
            }
        }
    }
    Ok(out)
}

#[tauri::command]
fn view_save(app: AppHandle, name: String, data: String) -> Result<(), String> {
    let file = view_file(&app, &name)?;
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, data).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &file).map_err(|e| e.to_string())
}

#[tauri::command]
fn view_remove(app: AppHandle, name: String) -> Result<(), String> {
    let file = view_file(&app, &name)?;
    match std::fs::remove_file(file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// Opens the folder of the view settings in the file manager.
#[tauri::command]
fn views_folder(app: AppHandle) -> Result<String, String> {
    Ok(views_dir(&app)?.to_string_lossy().into_owned())
}

/// Size and a hash of the content (FNV-1a over the first and last MiB), to find
/// the view settings of a file that was moved or renamed.
#[tauri::command]
fn file_fingerprint(path: String) -> Result<String, String> {
    use std::io::{Read, Seek, SeekFrom};
    const PART: u64 = 1 << 20;
    let mut file = std::fs::File::open(&path).map_err(|e| format!("{path}: {e}"))?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    let mut hash: u64 = 0xcbf29ce484222325;
    let mut feed = |bytes: &[u8]| {
        for b in bytes {
            hash ^= u64::from(*b);
            hash = hash.wrapping_mul(0x100000001b3);
        }
    };
    let mut buf = Vec::new();
    (&mut file).take(PART).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    feed(&buf);
    if size > 2 * PART {
        file.seek(SeekFrom::End(-(PART as i64))).map_err(|e| e.to_string())?;
        buf.clear();
        file.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        feed(&buf);
    }
    Ok(format!("{size}:{hash:016x}"))
}

/// Writes a print project file (only `.mdzprint`; created when missing).
#[tauri::command]
fn write_project(path: String, content: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.extension().is_some_and(|e| e.eq_ignore_ascii_case("mdzprint")) {
        return Err(format!("{path}: not a print project (.mdzprint)"));
    }
    let tmp = target.with_extension("mdzprint.tmp");
    std::fs::write(&tmp, content).map_err(|e| format!("{path}: {e}"))?;
    std::fs::rename(&tmp, &target).map_err(|e| format!("{path}: {e}"))
}

/// A file name safe on every system: no folders, no reserved characters or names.
fn safe_file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let mut out: String = base
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c })
        .collect();
    out = out.trim_matches(|c: char| c == '.' || c == ' ').to_string();
    if out.chars().count() > 150 {
        let ext = Path::new(&out).extension().and_then(|e| e.to_str()).filter(|e| e.len() <= 10).map(|e| format!(".{e}")).unwrap_or_default();
        out = out.chars().take(150 - ext.chars().count()).collect::<String>() + &ext;
    }
    let stem = out.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"];
    if out.is_empty() {
        out = "attachment".into();
    } else if reserved.contains(&stem.as_str()) {
        out = format!("_{out}");
    }
    out
}

/// Writes a file of a document (an attachment of a data box message, base64)
/// into `<temp>/Markdownz/attachments/<key>/` and returns its path. `key`
/// (a hash of the document's path) keeps files of different documents apart.
#[tauri::command]
fn extract_attachment(key: String, name: String, data: String) -> Result<String, String> {
    use base64::Engine;
    if key.is_empty() || key.len() > 32 || !key.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("bad key".into());
    }
    let clean: String = data.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD.decode(clean).map_err(|e| format!("{name}: {e}"))?;
    let dir = std::env::temp_dir().join("Markdownz").join("attachments").join(&key);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let target = dir.join(safe_file_name(&name));
    let same = std::fs::read(&target).is_ok_and(|old| old == bytes);
    if !same {
        let tmp = target.with_extension("mdz-part");
        std::fs::write(&tmp, &bytes).map_err(|e| format!("{name}: {e}"))?;
        std::fs::rename(&tmp, &target).map_err(|e| format!("{name}: {e}"))?;
    }
    Ok(target.to_string_lossy().into_owned())
}

#[tauri::command]
fn take_startup_files(state: State<'_, Mutex<Pending>>) -> Vec<String> {
    let mut pending = state.lock().unwrap();
    pending.ready = true;
    std::mem::take(&mut pending.files)
}

#[tauri::command]
fn print_page(window: WebviewWindow) -> Result<(), String> {
    window.print().map_err(|e| e.to_string())
}

/// Existing files named on a command line; relative paths are resolved against `cwd`.
/// Anything else (flags, OS-specific extras) is ignored.
fn files_from_args(args: impl IntoIterator<Item = String>, cwd: &Path) -> Vec<String> {
    args.into_iter()
        .filter(|a| !a.starts_with('-'))
        .map(|a| cwd.join(a))
        .filter(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
}

fn open_files(app: &AppHandle, files: Vec<String>) {
    if files.is_empty() {
        return;
    }
    let state = app.state::<Mutex<Pending>>();
    let mut pending = state.lock().unwrap();
    if pending.ready {
        let _ = app.emit("open-files", files);
    } else {
        pending.files.extend(files);
    }
    drop(pending);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn create_watcher(app: AppHandle, files: Arc<Mutex<HashSet<String>>>) -> Option<RecommendedWatcher> {
    let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(event) = res else { return };
        if !matches!(event.kind, EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)) {
            return;
        }
        let files = files.lock().unwrap();
        for path in event.paths {
            if files.contains(&path_key(&path)) {
                let _ = app.emit("doc-changed", path.to_string_lossy().into_owned());
            }
        }
    });
    match watcher {
        Ok(w) => Some(w),
        Err(e) => {
            eprintln!("file watching disabled: {e}");
            None
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let cwd = std::env::current_dir().unwrap_or_default();
    let startup = files_from_args(std::env::args().skip(1), &cwd);

    tauri::Builder::default()
        // Must be registered first: a second launch hands its files to this instance.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            open_files(app, files_from_args(argv.into_iter().skip(1), Path::new(&cwd)));
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .register_uri_scheme_protocol("mdzplugin", |ctx, request| plugins::serve(ctx.app_handle(), request))
        .manage(Mutex::new(Pending { ready: false, files: startup }))
        .setup(|app| {
            let files = Arc::new(Mutex::new(HashSet::new()));
            app.manage(DocWatcher {
                watcher: Mutex::new(create_watcher(app.handle().clone(), files.clone())),
                dirs: Mutex::new(HashSet::new()),
                files,
            });
            // The frontend shows the window after the first render to avoid a
            // blank flash; this is a fallback in case it fails to start.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(3));
                if let Some(window) = handle.get_webview_window("main") {
                    if !window.is_visible().unwrap_or(true) {
                        let _ = window.show();
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            browsers,
            open_url,
            read_doc,
            edit_doc,
            copy_file,
            resolve_path,
            read_binary,
            open_with,
            open_with_apps,
            open_with_app,
            open_folder,
            update_mode,
            watch_docs,
            load_state,
            save_state,
            view_list,
            view_save,
            view_remove,
            views_folder,
            file_fingerprint,
            write_project,
            extract_attachment,
            take_startup_files,
            print_page,
            plugins::plugin_index,
            plugins::plugin_install,
            plugins::plugin_remove,
            plugins::plugin_list,
            plugins::plugin_check,
            plugins::installer_plugins
        ])
        .build(tauri::generate_context!())
        .expect("error while building Markdownz")
        .run(|_app, _event| {
            // macOS delivers files opened via Finder / file association as events.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                let files = urls
                    .into_iter()
                    .filter_map(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                open_files(_app, files);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn program_of_a_browser_command() {
        assert_eq!(command_program(r#""C:\Program Files\Google\Chrome\Application\chrome.exe" --single-argument %1"#).as_deref(), Some(r"C:\Program Files\Google\Chrome\Application\chrome.exe"));
        assert_eq!(command_program(r"C:\Firefox\firefox.exe -osint -url %1").as_deref(), Some(r"C:\Firefox\firefox.exe"));
        assert_eq!(command_program("  "), None);
    }

    #[cfg(windows)]
    #[test]
    fn lists_recommended_apps_without_markdownz() {
        // Every Windows installation has Notepad for .txt.
        let dir = std::env::temp_dir().join("markdownz test assoc");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.txt");
        std::fs::write(&file, "x").unwrap();
        let apps = assoc::apps(&file, None).unwrap();
        assert!(apps.iter().any(|a| a.id.to_lowercase().ends_with("notepad.exe") || a.name.contains("Notepad")), "{:?}", apps.iter().map(|a| &a.name).collect::<Vec<_>>());
        let notepad = apps.iter().find(|a| a.name.contains("Notepad")).map(|a| a.id.clone());
        let without = assoc::apps(&file, notepad.as_deref().map(Path::new)).unwrap();
        assert_eq!(without.len() + 1, apps.len());
    }

    #[cfg(windows)]
    #[test]
    fn reads_the_file_description_of_a_program() {
        let windir = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let notepad = Path::new(&windir).join("System32").join("notepad.exe");
        let name = assoc::description(&notepad).unwrap_or_default();
        assert!(name.to_lowercase().contains("notepad") || name.to_lowercase().contains("poznámkový"), "{name:?}");
        assert_eq!(assoc::description(&Path::new(&windir).join("no such program.exe")), None);
    }

    #[test]
    fn args_keep_only_existing_files() {
        let cwd = std::env::temp_dir();
        std::fs::write(cwd.join("markdownz-args-test.md"), "x").unwrap();
        let args = ["--flag", "always", "markdownz-args-test.md"].map(String::from);
        let files = files_from_args(args, &cwd);
        assert_eq!(files, vec![cwd.join("markdownz-args-test.md").to_string_lossy().into_owned()]);
        std::fs::remove_file(cwd.join("markdownz-args-test.md")).unwrap();
    }

    #[test]
    fn read_doc_strips_bom() {
        let file = std::env::temp_dir().join("markdownz-bom-test.md");
        std::fs::write(&file, b"\xEF\xBB\xBF# Title").unwrap();
        let doc = read_doc(file.to_string_lossy().into_owned()).unwrap();
        assert_eq!(doc.content, "# Title");
        std::fs::remove_file(file).unwrap();
    }
}
