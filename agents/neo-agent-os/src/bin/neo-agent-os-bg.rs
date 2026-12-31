#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::{Duration, Instant};

/// Exit code emitted by `neo-agent-os` after staging a `self_update` when running
/// under `NEO_BG_SUPERVISED=1` supervision, asking `neo-agent-os-bg` to cleanly
/// release the old Job Object and respawn the newly installed binary.
const RESTART_FOR_UPDATE_EXIT_CODE: i32 = 75;
const RAPID_RESTART_WINDOW: Duration = Duration::from_secs(30);
const RAPID_RESTART_THRESHOLD: u32 = 5;
const CRASH_BACKOFF_SCHEDULE_SECS: &[u64] = &[1, 2, 4, 8, 15, 30];
const HEALTHY_RUN_RESET_WINDOW: Duration = Duration::from_secs(60);

fn restart_backoff(rapid_count: u32) -> Duration {
    if rapid_count > RAPID_RESTART_THRESHOLD {
        Duration::from_secs(2)
    } else {
        Duration::from_millis(250)
    }
}

fn crash_restart_backoff(consecutive_crashes: u32) -> Duration {
    let idx = consecutive_crashes
        .saturating_sub(1)
        .min((CRASH_BACKOFF_SCHEDULE_SECS.len() - 1) as u32) as usize;
    Duration::from_secs(CRASH_BACKOFF_SCHEDULE_SECS[idx])
}

fn next_crash_backoff(consecutive_crashes: u32, ran_for: Duration) -> (u32, Duration) {
    let next_count = if ran_for >= HEALTHY_RUN_RESET_WINDOW {
        1
    } else {
        consecutive_crashes.saturating_add(1)
    };
    (next_count, crash_restart_backoff(next_count))
}

fn append_supervisor_log(log_file: Option<&Path>, msg: &str) {
    use std::io::Write;
    let Some(path) = log_file else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[neo-agent-os-bg] {msg}");
    }
}

fn parse_launcher_args<I: IntoIterator<Item = OsString>>(
    args: I,
) -> (Option<PathBuf>, Vec<OsString>) {
    let mut log_file: Option<PathBuf> = None;
    let mut forwarded = Vec::new();
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        if arg == "--log-file" {
            if let Some(val) = iter.next() {
                log_file = Some(PathBuf::from(val));
            }
            continue;
        }
        if let Some(s) = arg.to_str() {
            if let Some(rest) = s.strip_prefix("--log-file=") {
                if !rest.is_empty() {
                    log_file = Some(PathBuf::from(rest));
                }
                continue;
            }
        }
        forwarded.push(arg);
    }
    (log_file, forwarded)
}

fn sibling_agent_binary(current_exe: &Path) -> PathBuf {
    let name = if cfg!(target_os = "windows") {
        "neo-agent-os.exe"
    } else {
        "neo-agent-os"
    };
    current_exe
        .parent()
        .map(|dir| dir.join(name))
        .unwrap_or_else(|| PathBuf::from(name))
}

#[cfg(target_os = "windows")]
mod win_job {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    type Handle = *mut c_void;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_BREAKAWAY_OK: u32 = 0x0000_0800;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> Handle;
        fn SetInformationJobObject(
            h_job: Handle,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> i32;
        fn CloseHandle(h_object: Handle) -> i32;
    }

    pub struct KillOnCloseJob(Handle);

    impl KillOnCloseJob {
        pub fn attach(child: &Child) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let mut info = JobObjectExtendedLimitInformation::default();
                info.basic_limit_information.limit_flags =
                    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
                let ok = SetInformationJobObject(
                    job,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    let _ = CloseHandle(job);
                    return None;
                }
                let assigned = AssignProcessToJobObject(job, child.as_raw_handle().cast::<c_void>());
                if assigned == 0 {
                    let _ = CloseHandle(job);
                    return None;
                }
                Some(Self(job))
            }
        }
    }

    impl Drop for KillOnCloseJob {
        fn drop(&mut self) {
            unsafe {
                if !self.0.is_null() {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }
}

fn open_log_stdio(log_file: Option<&Path>) -> (Stdio, Stdio) {
    if let Some(path) = log_file {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(out_file) = OpenOptions::new().create(true).append(true).open(path) {
            if let Ok(err_file) = out_file.try_clone() {
                return (Stdio::from(out_file), Stdio::from(err_file));
            }
            return (Stdio::from(out_file), Stdio::null());
        }
    }
    (Stdio::null(), Stdio::null())
}

fn main() -> ExitCode {
    let (log_file, forwarded) = parse_launcher_args(std::env::args_os().skip(1));
    let current_exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => return ExitCode::from(1),
    };
    let target_bin = sibling_agent_binary(&current_exe);

    let mut rapid_restarts: u32 = 0;
    let mut last_restart_at: Option<Instant> = None;
    let mut consecutive_crashes: u32 = 0;
    let mut launch_count: u64 = 0;
    let mut consecutive_not_found: u32 = 0;

    loop {
        let (stdout, stderr) = open_log_stdio(log_file.as_deref());

        let mut cmd = Command::new(&target_bin);
        cmd.args(&forwarded)
            .env("NEO_BG_SUPERVISED", "1")
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(stderr);
        if launch_count > 0 {
            cmd.env_remove("NEO_UPDATE_WAIT_PID");
        }
        launch_count = launch_count.saturating_add(1);

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let child_started = Instant::now();
        let mut child = match cmd.spawn() {
            Ok(c) => {
                consecutive_not_found = 0;
                c
            }
            Err(e) => {
                append_supervisor_log(
                    log_file.as_deref(),
                    &format!("failed to spawn {}: {e}", target_bin.display()),
                );
                if e.kind() == std::io::ErrorKind::NotFound {
                    consecutive_not_found = consecutive_not_found.saturating_add(1);
                    if consecutive_not_found >= 5 {
                        return ExitCode::from(1);
                    }
                }
                let (next_crashes, delay) =
                    next_crash_backoff(consecutive_crashes, Duration::ZERO);
                consecutive_crashes = next_crashes;
                std::thread::sleep(delay);
                continue;
            }
        };

        #[cfg(target_os = "windows")]
        let job = {
            let attached = win_job::KillOnCloseJob::attach(&child);
            if attached.is_none() {
                append_supervisor_log(
                    log_file.as_deref(),
                    "warning: failed to attach Windows KillOnCloseJob to child process; continuing without job object",
                );
            }
            attached
        };

        let wait_res = child.wait();
        let ran_for = child_started.elapsed();

        #[cfg(target_os = "windows")]
        drop(job);

        match wait_res {
            Ok(status) => match status.code() {
                Some(0) => return ExitCode::SUCCESS,
                Some(RESTART_FOR_UPDATE_EXIT_CODE) => {
                    consecutive_crashes = 0;
                    let now = Instant::now();
                    if last_restart_at
                        .is_some_and(|prev| now.duration_since(prev) <= RAPID_RESTART_WINDOW)
                    {
                        rapid_restarts = rapid_restarts.saturating_add(1);
                    } else {
                        rapid_restarts = 1;
                    }
                    last_restart_at = Some(now);
                    let delay = restart_backoff(rapid_restarts);
                    append_supervisor_log(
                        log_file.as_deref(),
                        &format!(
                            "child requested update restart (exit {RESTART_FOR_UPDATE_EXIT_CODE}); respawning in {}ms",
                            delay.as_millis()
                        ),
                    );
                    std::thread::sleep(delay);
                    continue;
                }
                Some(code) => {
                    let (next_crashes, delay) = next_crash_backoff(consecutive_crashes, ran_for);
                    consecutive_crashes = next_crashes;
                    append_supervisor_log(
                        log_file.as_deref(),
                        &format!(
                            "child exited unexpectedly with code {code} after {}s; respawning in {}s (crash #{consecutive_crashes})",
                            ran_for.as_secs(),
                            delay.as_secs()
                        ),
                    );
                    std::thread::sleep(delay);
                    continue;
                }
                None => return ExitCode::SUCCESS,
            },
            Err(e) => {
                let (next_crashes, delay) = next_crash_backoff(consecutive_crashes, ran_for);
                consecutive_crashes = next_crashes;
                append_supervisor_log(
                    log_file.as_deref(),
                    &format!(
                        "failed waiting on child ({e}); respawning in {}s (crash #{consecutive_crashes})",
                        delay.as_secs()
                    ),
                );
                std::thread::sleep(delay);
                continue;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_log_file_and_preserves_forwarded_args() {
        let raw = vec![
            OsString::from("--log-file"),
            OsString::from("C:\\neo\\logs\\agent.log"),
            OsString::from("--env-file"),
            OsString::from("C:\\neo\\cluster.env"),
            OsString::from("--policy"),
            OsString::from("C:\\neo\\policy.toml"),
        ];
        let (log, forwarded) = parse_launcher_args(raw);
        assert_eq!(log, Some(PathBuf::from("C:\\neo\\logs\\agent.log")));
        assert_eq!(
            forwarded,
            vec![
                OsString::from("--env-file"),
                OsString::from("C:\\neo\\cluster.env"),
                OsString::from("--policy"),
                OsString::from("C:\\neo\\policy.toml"),
            ]
        );

        let raw_eq = vec![
            OsString::from("--log-file=/tmp/a.log"),
            OsString::from("--one-shot-check"),
        ];
        let (log2, fwd2) = parse_launcher_args(raw_eq);
        assert_eq!(log2, Some(PathBuf::from("/tmp/a.log")));
        assert_eq!(fwd2, vec![OsString::from("--one-shot-check")]);
    }

    #[test]
    fn restart_backoff_escalates_on_rapid_restarts() {
        assert_eq!(RESTART_FOR_UPDATE_EXIT_CODE, 75);
        assert_eq!(restart_backoff(1), Duration::from_millis(250));
        assert_eq!(restart_backoff(RAPID_RESTART_THRESHOLD), Duration::from_millis(250));
        assert_eq!(restart_backoff(RAPID_RESTART_THRESHOLD + 1), Duration::from_secs(2));
    }

    #[test]
    fn crash_backoff_escalates_and_resets_after_healthy_run() {
        let mut crashes = 0u32;
        let expected_secs = [1u64, 2, 4, 8, 15, 30, 30, 30];
        for want in expected_secs {
            let (next, delay) = next_crash_backoff(crashes, Duration::from_secs(5));
            assert_eq!(delay, Duration::from_secs(want));
            crashes = next;
        }
        // Running healthy for >= 60s resets crash backoff back to 1s
        let (reset_count, reset_delay) = next_crash_backoff(crashes, Duration::from_secs(60));
        assert_eq!(reset_count, 1);
        assert_eq!(reset_delay, Duration::from_secs(1));
    }
}
