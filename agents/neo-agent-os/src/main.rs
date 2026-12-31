mod enroll;
mod executor;
mod file_transfer;
mod mcp;
mod policy;
mod prober;
mod protocol;
mod relay_bridge;
mod transport;
mod uninstall;
mod updater;

use clap::{Args, Parser, Subcommand};
use executor::best_effort_oom_score_adj;
use policy::Policy;
use prober::CapabilityProber;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use transport::{run_agent, run_one_shot_check, AgentConfig, AgentExit};

const DEFAULT_RELAY_URL: &str = "https://neo.1inch.cn:18443";
const DEFAULT_MASTER_ID: &str = "master-neo";
const DEFAULT_DEVICE_ID: &str = "os-agent-local";
const DEFAULT_MQTT_BIND: &str = "127.0.0.1:1883";

#[derive(Debug, Clone, Args)]
pub struct RunArgs {
    /// Load KEY=VALUE environment file before evaluating required fields (avoids secrets on argv)
    #[arg(long)]
    pub env_file: Option<PathBuf>,

    /// Cluster identifier (env: NEO_CLUSTER_ID)
    #[arg(long)]
    pub cluster: Option<String>,

    /// Device node identifier (env: NEO_DEVICE_ID)
    #[arg(long)]
    pub device_id: Option<String>,

    /// Relay base URL (env: NEO_RELAY_URL)
    #[arg(long)]
    pub relay_url: Option<String>,

    /// Relay auth token (env: NEO_TOKEN or NEO_RELAY_TOKEN)
    #[arg(long)]
    pub token: Option<String>,

    /// Cluster E2E encryption secret (env: NEO_E2E_KEY)
    #[arg(long)]
    pub e2e_key: Option<String>,

    /// Enrollment ID reported in initial manifest (env: NEO_ENROLL_ID)
    #[arg(long)]
    pub enroll_id: Option<String>,

    /// Local read-only policy TOML file (env: NEO_POLICY_PATH)
    #[arg(long)]
    pub policy: Option<PathBuf>,

    /// Master Neo node ID (env: NEO_MASTER_ID)
    #[arg(long)]
    pub master_id: Option<String>,

    /// Enable Tier 2 MCU MQTT/UART relay bridge
    #[arg(long, default_value_t = false)]
    pub relay: bool,

    /// MQTT bind address for Tier 2 relay bridge
    #[arg(long)]
    pub mqtt_bind: Option<String>,

    /// Serial UART device path for Tier 2 relay bridge
    #[arg(long)]
    pub uart_device: Option<PathBuf>,

    /// Directory for staged OTA artifacts and rollback state (env: NEO_OTA_CACHE_DIR)
    #[arg(long)]
    pub ota_cache_dir: Option<PathBuf>,

    /// Print capability manifest JSON and exit
    #[arg(long, default_value_t = false)]
    pub print_manifest: bool,

    /// Verify bootstrap, signal, and relay manifest framing once and exit
    #[arg(long, default_value_t = false)]
    pub one_shot_check: bool,
}

#[derive(Debug, Parser)]
#[command(
    name = "neo-agent-os",
    version,
    about = "Tier 1 OS Agent for Multi-Device Neo",
    args_conflicts_with_subcommands = true
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,

    #[command(flatten)]
    run: RunArgs,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Run the Tier 1 OS agent daemon (explicit alias for default mode)
    Run(RunArgs),
    /// Enroll this device using a one-click zero-trust enrollment ticket
    Enroll(enroll::EnrollArgs),
    /// Uninstall an enrolled cluster agent service and local configuration
    Uninstall(uninstall::UninstallArgs),
    /// Migrate/repair OS background service registration (e.g., Windows silent background launcher)
    RepairService(enroll::RepairServiceArgs),
}

/// On Windows, when the daemon itself is launched directly (e.g. from a legacy Task Scheduler
/// entry pointing at console-subsystem `neo-agent-os.exe` instead of `neo-agent-os-bg.exe`),
/// Windows allocates a standalone visible console / Windows Terminal window exclusively for
/// this process (`GetConsoleProcessList == 1`). Detach it immediately via `FreeConsole()`
/// while leaving interactive terminal runs (`powershell.exe` / `cmd.exe`, where count >= 2)
/// and explicit `NEO_KEEP_CONSOLE=1` debugging intact.
#[cfg(target_os = "windows")]
fn detach_standalone_console_if_owned() {
    use std::ffi::c_void;

    if std::env::var("NEO_KEEP_CONSOLE").ok().as_deref() == Some("1") {
        return;
    }

    type Handle = *mut c_void;
    const STD_INPUT_HANDLE: u32 = (-10i32) as u32;
    const STD_OUTPUT_HANDLE: u32 = (-11i32) as u32;
    const STD_ERROR_HANDLE: u32 = (-12i32) as u32;
    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const OPEN_EXISTING: u32 = 3;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
    const FILE_TYPE_DISK: u32 = 1;
    const FILE_TYPE_PIPE: u32 = 3;
    const INVALID_HANDLE_VALUE: Handle = (-1isize) as Handle;

    extern "system" {
        fn GetConsoleWindow() -> Handle;
        fn GetConsoleProcessList(lpdw_process_list: *mut u32, dw_process_count: u32) -> u32;
        fn FreeConsole() -> i32;
        fn GetStdHandle(n_std_handle: u32) -> Handle;
        fn SetStdHandle(n_std_handle: u32, h_handle: Handle) -> i32;
        fn GetFileType(h_file: Handle) -> u32;
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *mut c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: Handle,
        ) -> Handle;
    }

    unsafe {
        if GetConsoleWindow().is_null() {
            return;
        }
        let mut pids = [0u32; 4];
        let count = GetConsoleProcessList(pids.as_mut_ptr(), pids.len() as u32);
        if count == 1 {
            let is_redirected = |std_handle_id: u32| -> bool {
                let h = GetStdHandle(std_handle_id);
                !h.is_null()
                    && h != INVALID_HANDLE_VALUE
                    && matches!(GetFileType(h), FILE_TYPE_DISK | FILE_TYPE_PIPE)
            };
            let out_redirected = is_redirected(STD_OUTPUT_HANDLE);
            let err_redirected = is_redirected(STD_ERROR_HANDLE);
            let in_redirected = is_redirected(STD_INPUT_HANDLE);

            if FreeConsole() != 0 {
                // Immediately redirect un-redirected standard handles to NUL so
                // println!/eprintln! do not fail or abort on invalidated ConDrv handles.
                let nul_wide: [u16; 4] = [b'N' as u16, b'U' as u16, b'L' as u16, 0];
                let open_nul = |access: u32| -> Handle {
                    CreateFileW(
                        nul_wide.as_ptr(),
                        access,
                        FILE_SHARE_READ | FILE_SHARE_WRITE,
                        std::ptr::null_mut(),
                        OPEN_EXISTING,
                        FILE_ATTRIBUTE_NORMAL,
                        std::ptr::null_mut(),
                    )
                };
                if !out_redirected {
                    let h = open_nul(GENERIC_WRITE);
                    if !h.is_null() && h != INVALID_HANDLE_VALUE {
                        let _ = SetStdHandle(STD_OUTPUT_HANDLE, h);
                    }
                }
                if !err_redirected {
                    let h = open_nul(GENERIC_WRITE);
                    if !h.is_null() && h != INVALID_HANDLE_VALUE {
                        let _ = SetStdHandle(STD_ERROR_HANDLE, h);
                    }
                }
                if !in_redirected {
                    let h = open_nul(GENERIC_READ);
                    if !h.is_null() && h != INVALID_HANDLE_VALUE {
                        let _ = SetStdHandle(STD_INPUT_HANDLE, h);
                    }
                }
            }
        }
    }
}

fn sanitize_lock_token(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(64));
    for c in raw.chars() {
        if out.len() >= 64 {
            break;
        }
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            out.push(c);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "default".to_string()
    } else {
        out
    }
}

#[derive(Debug)]
enum LockAcquireError {
    Busy,
    Other(String),
}

pub(crate) struct InstanceLock {
    #[cfg(unix)]
    file: std::fs::File,
    #[cfg(target_os = "windows")]
    handle: *mut std::ffi::c_void,
    #[cfg(not(any(unix, target_os = "windows")))]
    _marker: (),
}

// SAFETY: On Unix `std::fs::File` is `Send`. On Windows the named mutex is created
// with `bInitialOwner = FALSE` so its existence tracks open handle count and
// `CloseHandle` may safely be invoked from any Tokio worker thread.
unsafe impl Send for InstanceLock {}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            unsafe {
                let _ = libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
            }
        }
        #[cfg(target_os = "windows")]
        {
            extern "system" {
                fn CloseHandle(h_object: *mut std::ffi::c_void) -> i32;
            }
            if !self.handle.is_null() {
                unsafe {
                    let _ = CloseHandle(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }
}

#[cfg(unix)]
fn unix_per_uid_lock_dirs(
    xdg_runtime_dir: Option<&std::ffi::OsStr>,
    temp_dir: &Path,
    uid: u32,
) -> Vec<PathBuf> {
    let mut dirs = Vec::with_capacity(2);
    if let Some(xdg) = xdg_runtime_dir.filter(|s| !s.is_empty()) {
        dirs.push(PathBuf::from(xdg).join("neo-agent-locks"));
    }
    let tmp_uid_dir = temp_dir.join(format!("neo-agent-locks-{uid}"));
    if !dirs.iter().any(|d| d == &tmp_uid_dir) {
        dirs.push(tmp_uid_dir);
    }
    dirs
}

#[cfg(unix)]
fn ensure_per_uid_lock_dir(dir: &Path, uid: u32) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!("lock dir {} is not a real directory", dir.display()),
                ));
            }
            if meta.uid() != uid {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!(
                        "lock dir {} is owned by uid {}, expected {uid}",
                        dir.display(),
                        meta.uid()
                    ),
                ));
            }
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(dir)?;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
            Ok(())
        }
        Err(e) => Err(e),
    }
}

#[cfg(unix)]
fn try_acquire_instance_lock_at(
    lock_dir: Option<&Path>,
    cluster_id: &str,
    device_id: &str,
) -> Result<InstanceLock, LockAcquireError> {
    use std::io::{Seek, SeekFrom, Write};
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;

    let file_name = format!(
        "agent-{}-{}.lock",
        sanitize_lock_token(cluster_id),
        sanitize_lock_token(device_id)
    );
    let uid = unsafe { libc::geteuid() };
    let mut candidates: Vec<(PathBuf, bool)> = Vec::with_capacity(3);
    if let Some(primary) = lock_dir {
        candidates.push((primary.to_path_buf(), false));
    }
    let xdg_runtime = std::env::var_os("XDG_RUNTIME_DIR");
    for fallback in unix_per_uid_lock_dirs(xdg_runtime.as_deref(), &std::env::temp_dir(), uid) {
        if !candidates.iter().any(|(existing, _)| existing == &fallback) {
            candidates.push((fallback, true));
        }
    }

    let mut open_errors = Vec::new();
    let mut opened_file = None;
    for (dir, is_per_uid_dir) in &candidates {
        let dir_res = if *is_per_uid_dir {
            ensure_per_uid_lock_dir(dir, uid)
        } else {
            std::fs::create_dir_all(dir)
        };
        let res = dir_res.and_then(|()| {
            std::fs::OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .mode(0o600)
                .open(dir.join(&file_name))
        });
        match res {
            Ok(f) => {
                opened_file = Some(f);
                break;
            }
            Err(e) => {
                open_errors.push(format!("{} ({e})", dir.display()));
            }
        }
    }

    let mut file = match opened_file {
        Some(f) => f,
        None => {
            return Err(LockAcquireError::Other(format!(
                "failed to open lock file in {}",
                open_errors.join(" or ")
            )));
        }
    };

    loop {
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            let _ = file.set_len(0);
            let _ = file.seek(SeekFrom::Start(0));
            let _ = write!(file, "{}\n", std::process::id());
            let _ = file.flush();
            return Ok(InstanceLock { file });
        }
        let err = std::io::Error::last_os_error();
        match err.raw_os_error() {
            Some(code) if code == libc::EINTR => continue,
            Some(code) if code == libc::EWOULDBLOCK || code == libc::EAGAIN => {
                return Err(LockAcquireError::Busy);
            }
            _ => {
                return Err(LockAcquireError::Other(format!("flock failed: {err}")));
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn try_acquire_instance_lock_at(
    _lock_dir: Option<&Path>,
    cluster_id: &str,
    device_id: &str,
) -> Result<InstanceLock, LockAcquireError> {
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;

    const ERROR_ACCESS_DENIED: u32 = 5;
    const ERROR_ALREADY_EXISTS: u32 = 183;

    extern "system" {
        fn CreateMutexW(
            lp_mutex_attributes: *mut c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn GetLastError() -> u32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    let mutex_name = format!(
        "Local\\NeoAgentOs_{}_{}",
        sanitize_lock_token(cluster_id),
        sanitize_lock_token(device_id)
    );
    let wide: Vec<u16> = OsStr::new(&mutex_name)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let handle = CreateMutexW(std::ptr::null_mut(), 0, wide.as_ptr());
        let last_err = GetLastError();
        if handle.is_null() {
            if last_err == ERROR_ACCESS_DENIED {
                return Err(LockAcquireError::Busy);
            }
            return Err(LockAcquireError::Other(format!(
                "CreateMutexW({mutex_name}) failed with Win32 error {last_err}"
            )));
        }
        if last_err == ERROR_ALREADY_EXISTS {
            let _ = CloseHandle(handle);
            return Err(LockAcquireError::Busy);
        }
        Ok(InstanceLock { handle })
    }
}

#[cfg(not(any(unix, target_os = "windows")))]
fn try_acquire_instance_lock_at(
    _lock_dir: Option<&Path>,
    _cluster_id: &str,
    _device_id: &str,
) -> Result<InstanceLock, LockAcquireError> {
    Ok(InstanceLock { _marker: () })
}

fn default_instance_lock_wait_for(has_update_wait_pid: bool) -> std::time::Duration {
    if has_update_wait_pid {
        std::time::Duration::from_secs(12)
    } else {
        std::time::Duration::from_secs(8)
    }
}

pub(crate) fn default_instance_lock_wait() -> std::time::Duration {
    default_instance_lock_wait_for(std::env::var_os("NEO_UPDATE_WAIT_PID").is_some())
}

pub(crate) async fn acquire_instance_lock_with_retry(
    lock_dir: Option<&Path>,
    cluster_id: &str,
    device_id: &str,
    max_wait: std::time::Duration,
) -> Result<Option<InstanceLock>, ()> {
    let start = std::time::Instant::now();
    loop {
        match try_acquire_instance_lock_at(lock_dir, cluster_id, device_id) {
            Ok(guard) => return Ok(Some(guard)),
            Err(LockAcquireError::Busy) => {
                if start.elapsed() >= max_wait {
                    return Err(());
                }
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
            Err(LockAcquireError::Other(e)) => {
                eprintln!(
                    "[neo-agent-os] warning: could not acquire OS instance lock for cluster={cluster_id} device={device_id}: {e}; continuing without lock"
                );
                return Ok(None);
            }
        }
    }
}

/// Waits for an OS termination signal (`SIGINT`/Ctrl-C on all platforms, plus `SIGTERM` on Unix).
/// Never resolves cleanly if signal listener registration returns `Err` (e.g., headless Windows
/// without an attached console), falling back to `std::future::pending()` instead.
pub(crate) async fn wait_for_shutdown_signal() -> &'static str {
    let ctrl_c = async {
        match tokio::signal::ctrl_c().await {
            Ok(()) => "SIGINT",
            Err(e) => {
                eprintln!(
                    "[neo-agent-os] warning: failed to register Ctrl-C handler ({e}); ignoring Ctrl-C"
                );
                std::future::pending::<&'static str>().await
            }
        }
    };

    #[cfg(unix)]
    {
        let sigterm = async {
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(mut stream) => {
                    if stream.recv().await.is_some() {
                        "SIGTERM"
                    } else {
                        std::future::pending::<&'static str>().await
                    }
                }
                Err(e) => {
                    eprintln!(
                        "[neo-agent-os] warning: failed to register SIGTERM handler ({e}); ignoring SIGTERM"
                    );
                    std::future::pending::<&'static str>().await
                }
            }
        };

        tokio::select! {
            sig = ctrl_c => sig,
            sig = sigterm => sig,
        }
    }

    #[cfg(not(unix))]
    {
        ctrl_c.await
    }
}

pub(crate) fn parse_env_str(content: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").map(str::trim_start).unwrap_or(line);
        let Some((raw_key, raw_val)) = line.split_once('=') else {
            continue;
        };
        let key = raw_key.trim();
        if key.is_empty() {
            continue;
        }
        let mut val = raw_val.trim();
        if val.len() >= 2
            && ((val.starts_with('"') && val.ends_with('"'))
                || (val.starts_with('\'') && val.ends_with('\'')))
        {
            val = &val[1..val.len() - 1];
        }
        map.insert(key.to_string(), val.to_string());
    }
    map
}

pub(crate) fn parse_env_file(path: &Path) -> Result<HashMap<String, String>, String> {
    let content = std::fs::read_to_string(path)
        .map_err(|e| format!("failed to read --env-file {}: {e}", path.display()))?;
    Ok(parse_env_str(&content))
}

#[derive(Debug, Default)]
struct ParsedExtraArgs {
    relay: bool,
    mqtt_bind: Option<String>,
    uart_device: Option<PathBuf>,
    ota_cache_dir: Option<PathBuf>,
}

fn parse_extra_args_str(raw: &str) -> ParsedExtraArgs {
    let mut parsed = ParsedExtraArgs::default();
    let tokens: Vec<&str> = raw.split_whitespace().collect();
    let mut i = 0;
    while i < tokens.len() {
        match tokens[i] {
            "--relay" => {
                parsed.relay = true;
                i += 1;
            }
            "--mqtt-bind" => {
                if let Some(v) = tokens.get(i + 1) {
                    parsed.mqtt_bind = Some((*v).to_string());
                    i += 2;
                } else {
                    i += 1;
                }
            }
            "--uart-device" => {
                if let Some(v) = tokens.get(i + 1) {
                    parsed.uart_device = Some(PathBuf::from(*v));
                    i += 2;
                } else {
                    i += 1;
                }
            }
            "--ota-cache-dir" => {
                if let Some(v) = tokens.get(i + 1) {
                    parsed.ota_cache_dir = Some(PathBuf::from(*v));
                    i += 2;
                } else {
                    i += 1;
                }
            }
            other => {
                if let Some(v) = other.strip_prefix("--mqtt-bind=") {
                    parsed.mqtt_bind = Some(v.to_string());
                } else if let Some(v) = other.strip_prefix("--uart-device=") {
                    parsed.uart_device = Some(PathBuf::from(v));
                } else if let Some(v) = other.strip_prefix("--ota-cache-dir=") {
                    parsed.ota_cache_dir = Some(PathBuf::from(v));
                }
                i += 1;
            }
        }
    }
    parsed
}

#[derive(Debug, Clone)]
struct ResolvedRunOptions {
    policy_path: PathBuf,
    cluster: Option<String>,
    device_id: String,
    relay_url: String,
    token: Option<String>,
    e2e_key: Option<String>,
    enroll_id: Option<String>,
    master_id: String,
    relay: bool,
    mqtt_bind: String,
    uart_device: Option<PathBuf>,
    ota_cache_dir: Option<PathBuf>,
    print_manifest: bool,
    one_shot_check: bool,
}

fn lookup_var<F>(env_file: &HashMap<String, String>, get_env: &F, key: &str) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    env_file
        .get(key)
        .filter(|s| !s.is_empty())
        .cloned()
        .or_else(|| get_env(key).filter(|s| !s.is_empty()))
}

fn resolve_run_options_with_env<F>(
    args: &RunArgs,
    env_file: &HashMap<String, String>,
    get_env: F,
) -> Result<ResolvedRunOptions, String>
where
    F: Fn(&str) -> Option<String>,
{
    let extra = lookup_var(env_file, &get_env, "NEO_EXTRA_ARGS")
        .map(|s| parse_extra_args_str(&s))
        .unwrap_or_default();

    let policy_path = args
        .policy
        .clone()
        .or_else(|| lookup_var(env_file, &get_env, "NEO_POLICY_PATH").map(PathBuf::from))
        .ok_or_else(|| "--policy (or NEO_POLICY_PATH) is required".to_string())?;

    let cluster = args
        .cluster
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| lookup_var(env_file, &get_env, "NEO_CLUSTER_ID"));

    let device_id = args
        .device_id
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| lookup_var(env_file, &get_env, "NEO_DEVICE_ID"))
        .unwrap_or_else(|| DEFAULT_DEVICE_ID.to_string());

    let relay_url = args
        .relay_url
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| lookup_var(env_file, &get_env, "NEO_RELAY_URL"))
        .unwrap_or_else(|| DEFAULT_RELAY_URL.to_string());

    // Prefer --token, then NEO_TOKEN (env-file then process env), then NEO_RELAY_TOKEN (env-file then process env).
    let token = args
        .token
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| lookup_var(env_file, &get_env, "NEO_TOKEN"))
        .or_else(|| lookup_var(env_file, &get_env, "NEO_RELAY_TOKEN"));

    let e2e_key = args
        .e2e_key
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| lookup_var(env_file, &get_env, "NEO_E2E_KEY"));

    let enroll_id = args
        .enroll_id
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| lookup_var(env_file, &get_env, "NEO_ENROLL_ID"));

    let master_id = args
        .master_id
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| lookup_var(env_file, &get_env, "NEO_MASTER_ID"))
        .unwrap_or_else(|| DEFAULT_MASTER_ID.to_string());

    let relay = args.relay || extra.relay;
    let mqtt_bind = args
        .mqtt_bind
        .clone()
        .filter(|s| !s.is_empty())
        .or(extra.mqtt_bind)
        .unwrap_or_else(|| DEFAULT_MQTT_BIND.to_string());
    let uart_device = args.uart_device.clone().or(extra.uart_device);
    let ota_cache_dir = args
        .ota_cache_dir
        .clone()
        .or_else(|| lookup_var(env_file, &get_env, "NEO_OTA_CACHE_DIR").map(PathBuf::from))
        .or(extra.ota_cache_dir);

    Ok(ResolvedRunOptions {
        policy_path,
        cluster,
        device_id,
        relay_url,
        token,
        e2e_key,
        enroll_id,
        master_id,
        relay,
        mqtt_bind,
        uart_device,
        ota_cache_dir,
        print_manifest: args.print_manifest,
        one_shot_check: args.one_shot_check,
    })
}

fn load_effective_policy(
    policy_path: &Path,
    sandbox_override_path: Option<&Path>,
) -> Result<Policy, String> {
    let base_policy = Policy::from_file(policy_path)?;
    if !base_policy.is_sandbox_locked() {
        if let Some(ov_path) = sandbox_override_path {
            if ov_path.exists() {
                match Policy::from_file(ov_path) {
                    Ok(override_policy) => return Ok(override_policy),
                    Err(e) => {
                        eprintln!(
                            "[neo-agent-os] warning: failed to load sandbox override {}: {e}; keeping base policy",
                            ov_path.display()
                        );
                    }
                }
            }
        }
    }
    Ok(base_policy)
}

async fn run_daemon_mode(args: RunArgs) {
    let env_file_map = match args.env_file.as_deref() {
        Some(path) => match parse_env_file(path) {
            Ok(m) => m,
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(2);
            }
        },
        None => HashMap::new(),
    };

    let opts = match resolve_run_options_with_env(&args, &env_file_map, |k| std::env::var(k).ok()) {
        Ok(o) => o,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };

    let sandbox_override_path = opts
        .ota_cache_dir
        .as_ref()
        .map(|d| d.join("sandbox-override.toml"));

    let initial_policy = match load_effective_policy(
        &opts.policy_path,
        sandbox_override_path.as_deref(),
    ) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("policy load error: {e}");
            std::process::exit(2);
        }
    };

    if opts.print_manifest {
        let pol_shared = Arc::new(std::sync::RwLock::new(initial_policy.clone()));
        let mcp_mgr = mcp::McpManager::new(
            pol_shared,
            opts.cluster.clone(),
            Some(opts.policy_path.clone()),
            sandbox_override_path.clone(),
            opts.ota_cache_dir.clone(),
        );
        mcp_mgr.discover_initial().await;
        let mcp_summary = mcp_mgr.catalog_summary().await;
        let manifest = CapabilityProber::probe_with_mcp(
            &initial_policy,
            &opts.device_id,
            opts.relay,
            Some(&opts.mqtt_bind),
            opts.uart_device.as_deref(),
            Some(mcp_summary),
        );
        println!(
            "{}",
            serde_json::to_string_pretty(&manifest).expect("manifest serialization")
        );
        return;
    }

    let cluster_id = opts.cluster.unwrap_or_else(|| {
        eprintln!("--cluster (or NEO_CLUSTER_ID) is required");
        std::process::exit(2);
    });
    let token = opts.token.unwrap_or_else(|| {
        eprintln!("--token (or NEO_TOKEN / NEO_RELAY_TOKEN) is required");
        std::process::exit(2);
    });
    let e2e_secret = opts.e2e_key.unwrap_or_else(|| {
        eprintln!("--e2e-key (or NEO_E2E_KEY) is required");
        std::process::exit(2);
    });

    let updater_state_path = opts
        .ota_cache_dir
        .as_ref()
        .map(|d| d.join("updater-state.json"));

    if !opts.one_shot_check {
        #[cfg(target_os = "windows")]
        {
            detach_standalone_console_if_owned();
            enroll::best_effort_self_heal_windows_service(
                &cluster_id,
                args.env_file.as_deref(),
                &opts.policy_path,
                opts.ota_cache_dir.as_deref(),
            );
        }
        updater::maybe_handoff_or_rollback_on_boot(
            updater_state_path.as_deref(),
            opts.ota_cache_dir.as_deref(),
        );
    }

    let restart_ctx = updater::RestartContext {
        cluster_id: cluster_id.clone(),
        env_file: args.env_file.clone(),
        policy_path: opts.policy_path.clone(),
        ota_cache_dir: opts.ota_cache_dir.clone(),
    };

    let cfg = AgentConfig {
        cluster_id,
        device_id: opts.device_id,
        master_id: opts.master_id,
        relay_url: opts.relay_url,
        token,
        e2e_secret,
        enroll_id: opts.enroll_id,
        relay_enabled: opts.relay,
        mqtt_bind: opts.mqtt_bind,
        uart_device: opts.uart_device,
        ota_cache_dir: opts.ota_cache_dir,
        updater_state_path,
        policy_path: Some(opts.policy_path),
        sandbox_override_path,
        #[cfg(test)]
        self_update_target: None,
    };

    if opts.one_shot_check {
        if let Err(e) = run_one_shot_check(&cfg, &initial_policy).await {
            eprintln!("one-shot-check failed: {e}");
            std::process::exit(1);
        }
        return;
    }

    let mut instance_lock = match acquire_instance_lock_with_retry(
        cfg.ota_cache_dir.as_deref(),
        &cfg.cluster_id,
        &cfg.device_id,
        default_instance_lock_wait(),
    )
    .await
    {
        Ok(guard) => guard,
        Err(()) => {
            eprintln!(
                "[neo-agent-os] another instance is already running for cluster={} device={}; exiting to avoid reconnect storm",
                cfg.cluster_id, cfg.device_id
            );
            std::process::exit(0);
        }
    };

    let policy = Arc::new(std::sync::RwLock::new(initial_policy));

    tokio::select! {
        res = run_agent(cfg, policy) => {
            match res {
                Ok(AgentExit::Restart(plan)) => {
                    // Release single-instance OS lock before exec/spawn handover.
                    drop(instance_lock.take());
                    if let Err(e) =
                        updater::perform_process_restart_with_context(&plan, Some(&restart_ctx))
                    {
                        eprintln!("neo-agent-os restart failed: {e}");
                        std::process::exit(1);
                    }
                }
                Ok(AgentExit::Stopped) => {}
                Err(e) => {
                    drop(instance_lock.take());
                    eprintln!("neo-agent-os exited with error: {e}");
                    std::process::exit(1);
                }
            }
        }
        sig = wait_for_shutdown_signal() => {
            eprintln!("[neo-agent-os] shutdown signal received ({sig})");
        }
    }
    drop(instance_lock);
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    best_effort_oom_score_adj(-500);

    let cli = Cli::parse();
    match cli.command {
        Some(Commands::Enroll(args)) => {
            if let Err(e) = enroll::run_enroll(args).await {
                eprintln!("enrollment failed: {e}");
                std::process::exit(1);
            }
        }
        Some(Commands::Uninstall(args)) => {
            if let Err(e) = uninstall::run_uninstall(args) {
                eprintln!("uninstall failed: {e}");
                std::process::exit(1);
            }
        }
        Some(Commands::RepairService(args)) => {
            if let Err(e) = enroll::run_repair_service(args) {
                eprintln!("repair-service failed: {e}");
                std::process::exit(1);
            }
        }
        Some(Commands::Run(run_args)) => {
            run_daemon_mode(run_args).await;
        }
        None => {
            run_daemon_mode(cli.run).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_env_file_comments_quotes_and_token_aliases() {
        let raw = r#"
# Comment line
   # Indented comment

NEO_CLUSTER_ID="personal"
NEO_DEVICE_ID='mac-mini-01'
NEO_RELAY_TOKEN="tok_from_relay_alias"
export NEO_E2E_KEY=secret_e2e_42
NEO_ENROLL_ID=enr_999
NEO_EXTRA_ARGS="--relay --mqtt-bind 127.0.0.1:1884"
"#;
        let map = parse_env_str(raw);
        assert_eq!(map.get("NEO_CLUSTER_ID").map(String::as_str), Some("personal"));
        assert_eq!(map.get("NEO_DEVICE_ID").map(String::as_str), Some("mac-mini-01"));
        assert_eq!(
            map.get("NEO_RELAY_TOKEN").map(String::as_str),
            Some("tok_from_relay_alias")
        );
        assert_eq!(map.get("NEO_E2E_KEY").map(String::as_str), Some("secret_e2e_42"));

        let cli = Cli::try_parse_from([
            "neo-agent-os",
            "--policy",
            "/tmp/policy.toml",
        ])
        .unwrap();
        let resolved = resolve_run_options_with_env(&cli.run, &map, |_| None).unwrap();
        assert_eq!(resolved.cluster.as_deref(), Some("personal"));
        assert_eq!(resolved.device_id, "mac-mini-01");
        assert_eq!(resolved.token.as_deref(), Some("tok_from_relay_alias"));
        assert_eq!(resolved.e2e_key.as_deref(), Some("secret_e2e_42"));
        assert_eq!(resolved.enroll_id.as_deref(), Some("enr_999"));
        assert!(resolved.relay);
        assert_eq!(resolved.mqtt_bind, "127.0.0.1:1884");

        // NEO_TOKEN takes precedence over NEO_RELAY_TOKEN
        let resolved2 = resolve_run_options_with_env(&cli.run, &map, |k| {
            if k == "NEO_TOKEN" {
                Some("tok_primary".to_string())
            } else {
                None
            }
        })
        .unwrap();
        assert_eq!(resolved2.token.as_deref(), Some("tok_primary"));
    }

    #[test]
    fn cli_supports_backward_compatible_flags_and_subcommands() {
        // Legacy invocation without subcommand
        let legacy = Cli::try_parse_from([
            "neo-agent-os",
            "--cluster",
            "corp",
            "--policy",
            "/etc/neo-agent/policy-corp.toml",
            "--enroll-id",
            "enr-1",
            "--one-shot-check",
        ])
        .unwrap();
        assert!(legacy.command.is_none());
        assert_eq!(legacy.run.cluster.as_deref(), Some("corp"));
        assert_eq!(legacy.run.enroll_id.as_deref(), Some("enr-1"));
        assert!(legacy.run.one_shot_check);

        // Explicit `run` subcommand
        let explicit_run = Cli::try_parse_from([
            "neo-agent-os",
            "run",
            "--env-file",
            "/etc/neo-agent/cluster-corp.env",
            "--policy",
            "/etc/neo-agent/policy-corp.toml",
        ])
        .unwrap();
        match explicit_run.command {
            Some(Commands::Run(r)) => {
                assert_eq!(
                    r.env_file.as_deref(),
                    Some(Path::new("/etc/neo-agent/cluster-corp.env"))
                );
            }
            other => panic!("expected Run subcommand, got {other:?}"),
        }

        // `enroll` subcommand
        let enr = Cli::try_parse_from([
            "neo-agent-os",
            "enroll",
            "--relay-url",
            "https://neo.1inch.cn:18443",
            "--ticket-stdin",
            "--mode",
            "foreground",
            "--skip-service",
        ])
        .unwrap();
        match enr.command {
            Some(Commands::Enroll(e)) => {
                assert_eq!(e.relay_url.as_deref(), Some("https://neo.1inch.cn:18443"));
                assert!(e.ticket_stdin);
                assert_eq!(e.mode, enroll::EnrollModeArg::Foreground);
                assert!(e.skip_service);
            }
            other => panic!("expected Enroll subcommand, got {other:?}"),
        }

        // `uninstall` subcommand
        let uninst = Cli::try_parse_from([
            "neo-agent-os",
            "uninstall",
            "--cluster",
            "personal",
            "--mode",
            "user",
            "--purge-workspace",
        ])
        .unwrap();
        match uninst.command {
            Some(Commands::Uninstall(u)) => {
                assert_eq!(u.cluster, "personal");
                assert_eq!(u.mode, uninstall::UninstallModeArg::User);
                assert!(u.purge_workspace);
            }
            other => panic!("expected Uninstall subcommand, got {other:?}"),
        }

        // `repair-service` subcommand
        let repair = Cli::try_parse_from([
            "neo-agent-os",
            "repair-service",
            "--cluster",
            "neo-ad0101",
        ])
        .unwrap();
        match repair.command {
            Some(Commands::RepairService(r)) => {
                assert_eq!(r.cluster.as_deref(), Some("neo-ad0101"));
                assert!(r.config_dir.is_none());
            }
            other => panic!("expected RepairService subcommand, got {other:?}"),
        }
    }

    #[test]
    fn load_effective_policy_respects_override_lock_and_corrupt_fallback() {
        use crate::policy::SandboxLevel;
        let root = std::env::temp_dir().join(format!(
            "neo_main_pol_override_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let ws = root.join("work");
        std::fs::create_dir_all(&ws).unwrap();
        let base_path = root.join("policy.toml");
        let ov_path = root.join("sandbox-override.toml");

        let base_unlocked = Policy::from_preset(
            SandboxLevel::Personal,
            vec![ws.to_string_lossy().into_owned()],
            false,
        )
        .unwrap();
        base_unlocked.persist_to_file(&base_path).unwrap();

        let ov_unr = Policy::from_preset(
            SandboxLevel::Unrestricted,
            vec![ws.to_string_lossy().into_owned()],
            false,
        )
        .unwrap();
        ov_unr.persist_to_file(&ov_path).unwrap();

        // Unlocked base + valid override => loads override
        let loaded = load_effective_policy(&base_path, Some(&ov_path)).unwrap();
        assert_eq!(loaded.effective_level(), SandboxLevel::Unrestricted);
        assert!(loaded.is_unrestricted());

        // Locked base + valid override => ignores override, keeps base
        let base_locked = Policy::from_preset(
            SandboxLevel::Corp,
            vec![ws.to_string_lossy().into_owned()],
            true,
        )
        .unwrap();
        base_locked.persist_to_file(&base_path).unwrap();
        let loaded_locked = load_effective_policy(&base_path, Some(&ov_path)).unwrap();
        assert_eq!(loaded_locked.effective_level(), SandboxLevel::Corp);
        assert!(loaded_locked.is_sandbox_locked());

        // Unlocked base + corrupt override => falls back to base gracefully
        base_unlocked.persist_to_file(&base_path).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&ov_path, std::fs::Permissions::from_mode(0o644));
        }
        std::fs::write(&ov_path, "this is not valid toml [[[").unwrap();
        let loaded_fallback = load_effective_policy(&base_path, Some(&ov_path)).unwrap();
        assert_eq!(loaded_fallback.effective_level(), SandboxLevel::Personal);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn single_instance_lock_blocks_duplicate_and_allows_handover_after_drop() {
        let dir = std::env::temp_dir().join(format!(
            "neo_instance_lock_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        let cluster = format!("cl-lock-{}", std::process::id());
        let device = "dev/01:alpha";

        let first = try_acquire_instance_lock_at(Some(&dir), &cluster, device).unwrap();

        // Second acquisition while first is held must fail with Busy
        assert!(matches!(
            try_acquire_instance_lock_at(Some(&dir), &cluster, device),
            Err(LockAcquireError::Busy)
        ));

        // Retry with short timeout must fail while first holds lock
        let timed_out = acquire_instance_lock_with_retry(
            Some(&dir),
            &cluster,
            device,
            std::time::Duration::from_millis(250),
        )
        .await;
        assert!(timed_out.is_err());

        // Different device_id in same cluster must succeed concurrently
        let other_dev = try_acquire_instance_lock_at(Some(&dir), &cluster, "dev-02").unwrap();
        drop(other_dev);

        // Handover: drop first lock after 150ms while second retries
        let releaser = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            drop(first);
        });
        let handed_over = acquire_instance_lock_with_retry(
            Some(&dir),
            &cluster,
            device,
            std::time::Duration::from_secs(2),
        )
        .await
        .expect("should acquire lock after handover");
        assert!(handed_over.is_some());
        releaser.await.unwrap();

        drop(handed_over);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_instance_lock_wait_allows_graceful_shutdown_handover() {
        assert_eq!(
            default_instance_lock_wait_for(false),
            std::time::Duration::from_secs(8)
        );
        assert_eq!(
            default_instance_lock_wait_for(true),
            std::time::Duration::from_secs(12)
        );
    }

    #[cfg(unix)]
    #[test]
    fn unix_per_uid_lock_dir_uses_0700_and_rejects_symlinks() {
        use std::ffi::OsStr;
        use std::os::unix::fs::PermissionsExt;

        let dirs_with_xdg =
            unix_per_uid_lock_dirs(Some(OsStr::new("/run/user/1042")), Path::new("/tmp"), 1042);
        assert_eq!(
            dirs_with_xdg,
            vec![
                PathBuf::from("/run/user/1042/neo-agent-locks"),
                PathBuf::from("/tmp/neo-agent-locks-1042"),
            ]
        );

        let dirs_no_xdg = unix_per_uid_lock_dirs(None, Path::new("/tmp"), 1042);
        assert_eq!(dirs_no_xdg, vec![PathBuf::from("/tmp/neo-agent-locks-1042")]);

        let dirs_empty_xdg = unix_per_uid_lock_dirs(Some(OsStr::new("")), Path::new("/tmp"), 1042);
        assert_eq!(dirs_empty_xdg, vec![PathBuf::from("/tmp/neo-agent-locks-1042")]);

        let uid = unsafe { libc::geteuid() };
        let base = std::env::temp_dir().join(format!(
            "neo_uid_lock_dir_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();

        let uid_dir = base.join(format!("neo-agent-locks-{uid}"));
        ensure_per_uid_lock_dir(&uid_dir, uid).unwrap();
        let mode = std::fs::metadata(&uid_dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);

        // Symlink in shared /tmp must be rejected
        let real_target = base.join("target");
        std::fs::create_dir_all(&real_target).unwrap();
        let sym_dir = base.join("sym-lock-dir");
        std::os::unix::fs::symlink(&real_target, &sym_dir).unwrap();
        assert!(ensure_per_uid_lock_dir(&sym_dir, uid).is_err());

        // Acquiring lock with `None` uses per-UID runtime/temp dir and still blocks duplicates
        let cluster = format!("cl-uid-fallback-{}", std::process::id());
        let g1 = try_acquire_instance_lock_at(None, &cluster, "dev-01").unwrap();
        assert!(matches!(
            try_acquire_instance_lock_at(None, &cluster, "dev-01"),
            Err(LockAcquireError::Busy)
        ));
        drop(g1);

        let _ = std::fs::remove_dir_all(&base);
    }
}
