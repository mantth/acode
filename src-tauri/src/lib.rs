use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent, Url};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct BackendState {
    child: Mutex<Option<Child>>,
    stderr_log: Arc<Mutex<String>>,
    url: String,
}

#[tauri::command]
fn get_backend_url(state: tauri::State<'_, BackendState>) -> String {
    state.url.clone()
}

fn find_free_port() -> Result<u16, String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("Failed to bind local port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to inspect bound port: {e}"))?
        .port();
    Ok(port)
}

fn normalize_node_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

fn resolve_cli_entry(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    // 1. Explicit override via ACODE_CLI_ENTRY
    if let Ok(custom) = std::env::var("ACODE_CLI_ENTRY") {
        let p = normalize_node_path(PathBuf::from(custom));
        if p.exists() {
            return Ok(p);
        }
    }

    let manifest_dist = normalize_node_path(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("dist"));
    let cwd_dist = std::env::current_dir()
        .ok()
        .map(|cwd| normalize_node_path(cwd.join("dist")));
    let bundled_dist = app
        .path()
        .resource_dir()
        .ok()
        .map(|res_dir| normalize_node_path(res_dir.join("dist")));

    // In dev builds prefer the fresh workspace dist/; in release builds prefer bundled resources.
    // Within each dist/ directory, prefer the self-contained desktop-backend.mjs bundle over cli.js.
    let mut dist_dirs: Vec<PathBuf> = Vec::new();
    if cfg!(debug_assertions) {
        dist_dirs.push(manifest_dist);
        if let Some(p) = cwd_dist {
            dist_dirs.push(p);
        }
        if let Some(p) = bundled_dist {
            dist_dirs.push(p);
        }
    } else {
        if let Some(p) = bundled_dist {
            dist_dirs.push(p);
        }
        dist_dirs.push(manifest_dist);
        if let Some(p) = cwd_dist {
            dist_dirs.push(p);
        }
    }

    for dir in dist_dirs {
        for filename in ["desktop-backend.mjs", "cli.js"] {
            let candidate = dir.join(filename);
            if candidate.exists() {
                return Ok(candidate);
            }
        }
    }

    Err("Could not locate dist/desktop-backend.mjs or dist/cli.js. Run `pnpm build` first.".to_string())
}

fn resolve_node_bin() -> PathBuf {
    // 1. Explicit override via ACODE_NODE_BIN
    if let Ok(custom) = std::env::var("ACODE_NODE_BIN") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return normalize_node_path(PathBuf::from(trimmed));
        }
    }

    // 2. Bundled Tauri externalBin sidecar placed next to the main executable
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let sidecar_name = if cfg!(windows) { "node.exe" } else { "node" };
            let candidate = normalize_node_path(exe_dir.join(sidecar_name));
            if candidate.exists() {
                return candidate;
            }
        }
    }

    // 3. Fallback to system PATH
    PathBuf::from("node")
}

fn spawn_acode_backend(
    app: &tauri::AppHandle,
    port: u16,
    stderr_log: Arc<Mutex<String>>,
) -> Result<Child, String> {
    let cli_entry = resolve_cli_entry(app)?;
    let node_bin = resolve_node_bin();

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&cli_entry)
        .arg("--frontend")
        .arg("gui")
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg(port.to_string())
        .env("ACODE_DESKTOP", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    if let Ok(ws) = std::env::var("ACODE_WORKSPACE") {
        if !ws.trim().is_empty() {
            cmd.arg("--cwd").arg(ws);
        }
    }

    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "Failed to launch acode backend via `{}`: {e}",
            node_bin.display()
        )
    })?;

    if let Some(stderr) = child.stderr.take() {
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                eprintln!("[acode-backend] {line}");
                if let Ok(mut buf) = stderr_log.lock() {
                    if buf.len() < 4096 {
                        if !buf.is_empty() {
                            buf.push('\n');
                        }
                        buf.push_str(&line);
                    }
                }
            }
        });
    }

    Ok(child)
}

fn read_recent_stderr(app: &tauri::AppHandle) -> String {
    if let Some(state) = app.try_state::<BackendState>() {
        if let Ok(buf) = state.stderr_log.lock() {
            return buf.trim().to_string();
        }
    }
    String::new()
}

fn wait_for_health(app: &tauri::AppHandle, port: u16, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    let addr = format!("127.0.0.1:{port}");
    while Instant::now() < deadline {
        if let Some(state) = app.try_state::<BackendState>() {
            if let Ok(mut guard) = state.child.lock() {
                if let Some(child) = guard.as_mut() {
                    if let Ok(Some(status)) = child.try_wait() {
                        // Give stderr reader thread a brief moment to flush remaining lines
                        thread::sleep(Duration::from_millis(80));
                        let details = read_recent_stderr(app);
                        return if details.is_empty() {
                            Err(format!(
                                "acode backend exited unexpectedly with status {status}."
                            ))
                        } else {
                            Err(format!(
                                "acode backend exited unexpectedly with status {status}:\n{details}"
                            ))
                        };
                    }
                }
            }
        }

        if let Ok(mut stream) = TcpStream::connect(&addr) {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let req = format!(
                "GET /api/health HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
            );
            if stream.write_all(req.as_bytes()).is_ok() {
                let mut buf = [0u8; 128];
                if let Ok(n) = stream.read(&mut buf) {
                    let resp = String::from_utf8_lossy(&buf[..n]);
                    if resp.contains("200 OK") {
                        return Ok(());
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(120));
    }

    let details = read_recent_stderr(app);
    if details.is_empty() {
        Err(format!(
            "Timed out waiting for local acode backend at http://{addr}/api/health."
        ))
    } else {
        Err(format!(
            "Timed out waiting for local acode backend at http://{addr}/api/health:\n{details}"
        ))
    }
}

fn navigate_main_window(handle: &tauri::AppHandle, target_url: String) {
    let nav_handle = handle.clone();
    let _ = handle.run_on_main_thread(move || {
        if let Some(win) = nav_handle.get_webview_window("main") {
            if let Ok(parsed) = Url::parse(&target_url) {
                let _ = win.navigate(parsed);
            }
        }
    });
}

fn show_startup_error(handle: &tauri::AppHandle, message: String) {
    eprintln!("[acode-desktop] {message}");
    let err_handle = handle.clone();
    let encoded =
        serde_json::to_string(&message).unwrap_or_else(|_| "\"Startup failed\"".to_string());
    let script = format!("window.__acodeShowError && window.__acodeShowError({encoded});");
    let _ = handle.run_on_main_thread(move || {
        if let Some(win) = err_handle.get_webview_window("main") {
            let _ = win.eval(&script);
        }
    });
}

fn stop_backend(state: &BackendState) {
    if let Ok(mut guard) = state.child.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![get_backend_url])
        .setup(|app| {
            let handle = app.handle().clone();

            // Support attaching to an externally running `acode --frontend gui` server
            if let Ok(external_url) = std::env::var("ACODE_GUI_URL") {
                let trimmed = external_url.trim().to_string();
                if !trimmed.is_empty() {
                    app.manage(BackendState {
                        child: Mutex::new(None),
                        stderr_log: Arc::new(Mutex::new(String::new())),
                        url: trimmed.clone(),
                    });
                    navigate_main_window(&handle, trimmed);
                    return Ok(());
                }
            }

            let port = match find_free_port() {
                Ok(p) => p,
                Err(err) => {
                    app.manage(BackendState {
                        child: Mutex::new(None),
                        stderr_log: Arc::new(Mutex::new(String::new())),
                        url: String::new(),
                    });
                    let err_handle = handle.clone();
                    thread::spawn(move || {
                        thread::sleep(Duration::from_millis(250));
                        show_startup_error(&err_handle, err);
                    });
                    return Ok(());
                }
            };

            let target_url = format!("http://127.0.0.1:{port}/");
            let stderr_log = Arc::new(Mutex::new(String::new()));
            let child = match spawn_acode_backend(&handle, port, Arc::clone(&stderr_log)) {
                Ok(c) => c,
                Err(err) => {
                    app.manage(BackendState {
                        child: Mutex::new(None),
                        stderr_log,
                        url: target_url,
                    });
                    let err_handle = handle.clone();
                    thread::spawn(move || {
                        thread::sleep(Duration::from_millis(250));
                        show_startup_error(&err_handle, err);
                    });
                    return Ok(());
                }
            };

            app.manage(BackendState {
                child: Mutex::new(Some(child)),
                stderr_log,
                url: target_url.clone(),
            });

            // Wait for local HTTP gateway on a background thread, then navigate on the main thread
            let nav_handle = handle.clone();
            thread::spawn(move || {
                match wait_for_health(&nav_handle, port, Duration::from_secs(20)) {
                    Ok(()) => navigate_main_window(&nav_handle, target_url),
                    Err(err) => show_startup_error(&nav_handle, err),
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building acode desktop application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            if let Some(state) = app_handle.try_state::<BackendState>() {
                stop_backend(&state);
            }
        }
    });
}
