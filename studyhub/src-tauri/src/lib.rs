use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    env,
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
use tauri::{AppHandle, Manager};

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgeRequest {
    service: String,
    action: String,
    input: Value,
}

#[derive(Debug, Deserialize)]
struct BridgeResponse {
    ok: bool,
    result: Option<Value>,
    error: Option<BridgeError>,
}

#[derive(Debug, Deserialize)]
struct BridgeError {
    message: String,
    code: Option<Value>,
    status: Option<Value>,
}

fn bridge_path(app: &AppHandle) -> Result<PathBuf, String> {
    let development = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../bridge/bridge.mjs");
    if development.exists() {
        return Ok(development);
    }

    app.path()
        .resource_dir()
        .map(|directory| directory.join("bridge/bridge.mjs"))
        .map_err(|error| format!("Cannot resolve StudyHub resources: {error}"))
}

fn sessions_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join("sessions"))
        .map_err(|error| format!("Cannot resolve the StudyHub data directory: {error}"))
}

fn ensure_sessions_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let sessions = sessions_dir(app)?;
    std::fs::create_dir_all(&sessions)
        .map_err(|error| format!("Cannot create the StudyHub data directory: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&sessions, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("Cannot secure the StudyHub data directory: {error}"))?;
    }
    Ok(sessions)
}

fn session_path(app: &AppHandle, service: &str) -> Result<PathBuf, String> {
    let file_name = match service {
        "changyan" | "zhixue" => "changyan-account.json",
        "xinjiaoyu" => "xinjiaoyu.json",
        _ => return Err(format!("Unsupported service: {service}")),
    };
    Ok(sessions_dir(app)?.join(file_name))
}

fn path_value(path: PathBuf) -> Value {
    Value::String(path.to_string_lossy().into_owned())
}

#[tauri::command]
fn managed_session_paths(app: AppHandle) -> Result<Value, String> {
    ensure_sessions_dir(&app)?;

    let existing = |service: &str| -> Result<Value, String> {
        let path = session_path(&app, service)?;
        Ok(if path.is_file() {
            path_value(path)
        } else {
            Value::String(String::new())
        })
    };

    Ok(json!({
        "changyan": existing("changyan")?,
        "zhixue": existing("zhixue")?,
        "xinjiaoyu": existing("xinjiaoyu")?,
    }))
}

#[tauri::command]
async fn api_call(
    app: AppHandle,
    service: String,
    action: String,
    input: Value,
) -> Result<Value, String> {
    let bridge = bridge_path(&app)?;
    let sessions = ensure_sessions_dir(&app)?;
    let mut managed_input = match input {
        Value::Object(values) => values,
        _ => Map::new(),
    };
    managed_input.insert(
        "sessionPath".to_owned(),
        path_value(session_path(&app, &service)?),
    );
    managed_input.insert(
        "browserProfileDir".to_owned(),
        path_value(sessions.join("xinjiaoyu-browser-profile")),
    );
    managed_input.insert(
        "captchaProfileDir".to_owned(),
        path_value(sessions.join("changyan-captcha-browser-profile")),
    );
    let node = env::var("STUDYHUB_NODE").unwrap_or_else(|_| "node".to_owned());
    let request = serde_json::to_vec(&BridgeRequest {
        service,
        action,
        input: Value::Object(managed_input),
    })
    .map_err(|error| format!("Cannot encode API request: {error}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        let mut child = Command::new(node)
            .arg(bridge)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| {
                format!("Cannot start the API bridge. Make sure Node.js 20+ is installed: {error}")
            })?;

        child
            .stdin
            .take()
            .ok_or_else(|| "Cannot open API bridge input".to_owned())?
            .write_all(&request)
            .map_err(|error| format!("Cannot send API request: {error}"))?;

        let output = child
            .wait_with_output()
            .map_err(|error| format!("API bridge failed: {error}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "API bridge exited with {}: {stderr}",
                output.status
            ));
        }

        let response: BridgeResponse = serde_json::from_slice(&output.stdout).map_err(|error| {
            let stderr = String::from_utf8_lossy(&output.stderr);
            format!("API bridge returned invalid JSON: {error}. {stderr}")
        })?;
        if response.ok {
            Ok(response.result.unwrap_or(Value::Null))
        } else {
            let error = response.error.unwrap_or(BridgeError {
                message: "Unknown API error".to_owned(),
                code: None,
                status: None,
            });
            let suffix = match (error.code, error.status) {
                (Some(code), Some(status)) => format!(" (code: {code}, status: {status})"),
                (Some(code), None) => format!(" (code: {code})"),
                (None, Some(status)) => format!(" (status: {status})"),
                (None, None) => String::new(),
            };
            Err(format!("{}{}", error.message, suffix))
        }
    })
    .await
    .map_err(|error| format!("API task was cancelled: {error}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![api_call, managed_session_paths])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
