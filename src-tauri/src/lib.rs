use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent, Url};

struct BackendState {
    child: Mutex<Option<Child>>,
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

fn resolve_cli_entry(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    // 1. Explicit override via ACODE_CLI_ENTRY
    if let Ok(custom) = std::env::var("ACODE_CLI_ENTRY") {
        let p = PathBuf::from(custom);
        if p.exists() {
            return Ok(p);
        }
    }

    // 2. Bundled resource directory (production Tauri bundle)
    if let Ok(res_dir) = app.path().resource_dir() {
        let bundled = res_dir.join("dist").join("cli.js");
        if bundled.exists() {
            return Ok(bundled);
        }
    }

    // 3. Development repo layout relative to src-tauri or current working directory
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let dev_candidate = manifest_dir.join("..").join("dist").join("cli.js");
    if dev_candidate.exists() {
        return Ok(dev_candidate);
    }

    if let Ok(cwd) = std::env::current_dir() {
        let cwd_candidate = cwd.join("dist").join("cli.js");
        if cwd_candidate.exists() {
            return Ok(cwd_candidate);
        }
    }

    Err("Could not locate dist/cli.js. Run `pnpm build` first.".to_string())
}

fn spawn_acode_backend(app: &tauri::AppHandle, port: u16) -> Result<Child, String> {
    let cli_entry = resolve_cli_entry(app)?;
    let node_bin = std::env::var("ACODE_NODE_BIN").unwrap_or_else(|_| "node".to_string());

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
        .stderr(Stdio::inherit());

    if let Ok(ws) = std::env::var("ACODE_WORKSPACE") {
        if !ws.trim().is_empty() {
            cmd.arg("--cwd").arg(ws);
        }
    }

    cmd.spawn()
        .map_err(|e| format!("Failed to launch acode backend via `{node_bin}`: {e}"))
}

fn wait_for_health(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let addr = format!("127.0.0.1:{port}");
    while Instant::now() < deadline {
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
                        return true;
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(120));
    }
    false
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
                        url: trimmed.clone(),
                    });
                    if let Some(win) = app.get_webview_window("main") {
                        if let Ok(parsed) = Url::parse(&trimmed) {
                            let _ = win.navigate(parsed);
                        }
                    }
                    return Ok(());
                }
            }

            let port = find_free_port().map_err(std::io::Error::other)?;
            let child = spawn_acode_backend(&handle, port).map_err(std::io::Error::other)?;
            let target_url = format!("http://127.0.0.1:{port}/");

            app.manage(BackendState {
                child: Mutex::new(Some(child)),
                url: target_url.clone(),
            });

            // Wait for local HTTP gateway on a background thread, then navigate the webview
            let nav_handle = handle.clone();
            thread::spawn(move || {
                if wait_for_health(port, Duration::from_secs(20)) {
                    if let Some(win) = nav_handle.get_webview_window("main") {
                        if let Ok(parsed) = Url::parse(&target_url) {
                            let _ = win.navigate(parsed);
                        }
                    }
                } else {
                    eprintln!("[acode-desktop] Timed out waiting for backend at {target_url}");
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
