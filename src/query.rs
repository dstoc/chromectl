use crate::{sessions, synced, transport, windows};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    io::{self, Write},
    num::NonZeroU32,
    process::ExitCode,
    thread,
    time::{Duration, Instant},
};

pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const PARALLEL_PROFILES: usize = 16;
const MAX_TABS: usize = 65_536;
const MAX_TEXT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Serialize)]
struct Profile {
    profile_id: String,
    profile_label: Option<String>,
}

#[derive(Serialize)]
struct ConnectedProfile {
    #[serde(flatten)]
    profile: Profile,
    #[serde(skip)]
    connection_version: Option<Version>,
}

#[derive(Deserialize, Serialize)]
struct TabData {
    window_id: NonZeroU32,
    tab_id: NonZeroU32,
    title: String,
    url: String,
    active: bool,
    #[serde(deserialize_with = "Option::deserialize")]
    last_accessed_ms: Option<u64>,
}

#[derive(Serialize)]
struct Tab {
    #[serde(flatten)]
    profile: Profile,
    tab_ref: String,
    #[serde(flatten)]
    data: TabData,
}

#[derive(Deserialize)]
struct Page {
    tabs: Vec<TabData>,
    #[serde(deserialize_with = "Option::deserialize")]
    next_cursor: Option<String>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) enum Problem {
    NotConnected,
    PermissionDenied(&'static str),
    Timeout,
    Unavailable,
}

impl Problem {
    fn denied(method: &str) -> Self {
        Self::PermissionDenied(match method {
            "synced_tabs" | "open_synced" => "Synced tabs are disabled for this Chrome profile.",
            _ => "Recently closed sessions are disabled for this Chrome profile.",
        })
    }
    pub(crate) fn detail(self) -> (&'static str, &'static str) {
        match self {
            Self::NotConnected => ("not_connected", "No matching Chrome profile is connected."),
            Self::PermissionDenied(message) => ("permission_denied", message),
            Self::Timeout => (
                "timeout",
                "The Chrome profile did not respond before the deadline.",
            ),
            Self::Unavailable => (
                "unavailable",
                "The Chrome profile could not complete the request.",
            ),
        }
    }
}

impl From<io::Error> for Problem {
    fn from(error: io::Error) -> Self {
        use io::ErrorKind::*;
        match error.kind() {
            TimedOut | WouldBlock => Self::Timeout,
            NotFound | ConnectionRefused => Self::NotConnected,
            _ => Self::Unavailable,
        }
    }
}

pub(crate) fn request(
    profile: &str,
    method: &str,
    params: Value,
    deadline: Instant,
) -> Result<Value, Problem> {
    if Instant::now() >= deadline {
        return Err(Problem::Timeout);
    }
    let mut reply = transport::call(profile, method, params, deadline)?;
    if let Some(result) = reply.get_mut("result") {
        return Ok(result.take());
    }
    let error = &reply["error"];
    let session_method = matches!(method, "recent" | "restore" | "synced_tabs" | "open_synced");
    if session_method && !error["message"].is_string() {
        return Err(Problem::Unavailable);
    }
    Err(match error["code"].as_str() {
        Some("permission_denied") if session_method => Problem::denied(method),
        Some("stale_target") if matches!(method, "restore" | "open_synced") => {
            Problem::NotConnected
        }
        Some("timeout") => Problem::Timeout,
        Some("not_connected") => Problem::NotConnected,
        _ => Problem::Unavailable,
    })
}

fn read_tabs(profile: &str, deadline: Instant) -> Result<Vec<Tab>, Problem> {
    let mut tabs = Vec::new();
    let mut ids = HashSet::new();
    let mut text_bytes = 0;
    let mut cursor: Option<String> = None;
    loop {
        let result = request(profile, "tabs", json!({"cursor": cursor}), deadline)?;
        let page: Page = serde_json::from_value(result).map_err(|_| Problem::Unavailable)?;
        if tabs.len() + page.tabs.len() > MAX_TABS
            || (page.tabs.is_empty() && page.next_cursor.is_some())
        {
            return Err(Problem::Unavailable);
        }
        for data in page.tabs {
            text_bytes += data.title.len() + data.url.len();
            if text_bytes > MAX_TEXT_BYTES
                || data.window_id.get() > i32::MAX as u32
                || data.tab_id.get() > i32::MAX as u32
                || !ids.insert(data.tab_id)
            {
                return Err(Problem::Unavailable);
            }
            tabs.push(Tab {
                profile: Profile {
                    profile_id: profile.to_owned(),
                    profile_label: None,
                },
                tab_ref: format!("{profile}.{}", data.tab_id),
                data,
            });
        }
        match page.next_cursor {
            None => break,
            Some(next)
                if !next.is_empty() && next.len() <= 256 && cursor.as_ref() != Some(&next) =>
            {
                cursor = Some(next);
            }
            Some(_) => return Err(Problem::Unavailable),
        }
    }
    tabs.sort_unstable_by_key(|tab| (tab.data.window_id, tab.data.tab_id));
    Ok(tabs)
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Rows {
    Profiles(Vec<ConnectedProfile>),
    #[serde(rename = "profiles")]
    WindowProfiles(Vec<windows::Profile>),
    Tabs(Vec<Tab>),
    Sessions(Vec<sessions::Session>),
    #[serde(rename = "tabs")]
    SyncedTabs(Vec<synced::Tab>),
}

#[derive(Serialize)]
struct Warning {
    profile_id: String,
    code: &'static str,
    message: &'static str,
}

#[derive(Serialize)]
struct Snapshot {
    schema_version: u8,
    #[serde(flatten)]
    rows: Rows,
    warnings: Vec<Warning>,
}

fn read_status(profile: &str, deadline: Instant) -> Result<Vec<ConnectedProfile>, Problem> {
    #[derive(Deserialize)]
    struct Status {
        #[serde(deserialize_with = "Option::deserialize")]
        profile_label: Option<String>,
    }
    let result = request(profile, "status", json!({}), deadline)?;
    let connection_version = result["connection_version"]
        .as_str()
        .filter(|value| value.len() <= 128)
        .and_then(|value| Version::parse(value).ok());
    let status: Status = serde_json::from_value(result).map_err(|_| Problem::Unavailable)?;
    Ok(vec![ConnectedProfile {
        profile: Profile {
            profile_id: profile.to_owned(),
            profile_label: status.profile_label,
        },
        connection_version,
    }])
}

fn collect<T: Send>(
    profiles: &[String],
    deadline: Instant,
    query: fn(&str, Instant) -> Result<Vec<T>, Problem>,
) -> (Vec<T>, Vec<Warning>) {
    let mut rows = Vec::new();
    let mut warnings = Vec::new();
    // Reserve time for later profiles even when every connection in an early batch stalls.
    let batches = profiles.chunks(PARALLEL_PROFILES);
    let total = batches.len();
    for (index, batch) in batches.enumerate() {
        let now = Instant::now();
        let remaining = u32::try_from(total - index).unwrap_or(u32::MAX);
        let slice = deadline.saturating_duration_since(now) / remaining;
        let batch_deadline = now + slice;
        thread::scope(|scope| {
            let workers: Vec<_> = batch
                .iter()
                .map(|profile| {
                    let worker = thread::Builder::new()
                        .spawn_scoped(scope, move || query(profile, batch_deadline));
                    (profile, worker)
                })
                .collect();
            for (profile, worker) in workers {
                let result = worker
                    .map_err(|_| Problem::Unavailable)
                    .and_then(|worker| worker.join().unwrap_or(Err(Problem::Unavailable)));
                match result {
                    Ok(values) => rows.extend(values),
                    Err(problem) => {
                        let (code, message) = problem.detail();
                        warnings.push(Warning {
                            profile_id: profile.clone(),
                            code,
                            message,
                        });
                    }
                }
            }
        });
    }
    (rows, warnings)
}

fn snapshot(method: &str, selected: Option<&str>) -> Result<Snapshot, Problem> {
    let deadline = Instant::now() + REQUEST_TIMEOUT;
    let mut profiles = transport::discover()?;
    profiles.retain(|id| selected.is_none_or(|selected| id == selected));
    profiles.sort_unstable();

    let (rows, warnings) = match method {
        "tabs" => {
            let (tabs, warnings) = collect(&profiles, deadline, read_tabs);
            (Rows::Tabs(tabs), warnings)
        }
        "status" => {
            let (profiles, warnings) = collect(&profiles, deadline, read_status);
            (Rows::Profiles(profiles), warnings)
        }
        "windows" => {
            let (profiles, warnings) = collect(&profiles, deadline, windows::read);
            (Rows::WindowProfiles(profiles), warnings)
        }
        "recent" => {
            let (mut sessions, warnings) = collect(&profiles, deadline, sessions::recent);
            // Preserve profile order and Chrome's list order when timestamps tie.
            sessions.sort_by_key(|session| std::cmp::Reverse(session.last_modified_s()));
            (Rows::Sessions(sessions), warnings)
        }
        "synced_tabs" => {
            let (mut tabs, warnings) = collect(&profiles, deadline, synced::list);
            tabs.sort_by_key(|tab| std::cmp::Reverse(tab.last_modified_s()));
            (Rows::SyncedTabs(tabs), warnings)
        }
        _ => return Err(Problem::Unavailable),
    };
    if warnings.len() == profiles.len() {
        if !warnings.is_empty() && warnings.iter().all(|w| w.code == "timeout") {
            return Err(Problem::Timeout);
        }
        if matches!(method, "recent" | "synced_tabs")
            && warnings.iter().any(|w| w.code == "permission_denied")
            && warnings
                .iter()
                .all(|w| matches!(w.code, "permission_denied" | "not_connected"))
        {
            return Err(Problem::denied(method));
        }
        if warnings.iter().any(|w| w.code != "not_connected") {
            return Err(Problem::Unavailable);
        }
        if method != "status" {
            return Err(Problem::NotConnected);
        }
    }
    Ok(Snapshot {
        schema_version: 1,
        rows,
        warnings,
    })
}

pub(crate) fn write_json(value: &impl Serialize) -> io::Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, value)?;
    writeln!(out)
}

impl Snapshot {
    fn display(&self, json: bool) -> io::Result<()> {
        if json {
            return write_json(self);
        }
        let mut out = io::stdout().lock();
        match &self.rows {
            Rows::WindowProfiles(_) => return write_json(self),
            Rows::Tabs(tabs) => {
                for tab in tabs {
                    writeln!(
                        out,
                        "{}\t{}\t{}",
                        tab.tab_ref,
                        tab.data.title.escape_debug(),
                        tab.data.url.escape_debug()
                    )?;
                }
            }
            Rows::SyncedTabs(tabs) => {
                for tab in tabs {
                    writeln!(out, "{tab}")?;
                }
            }
            Rows::Sessions(sessions) => {
                for session in sessions {
                    writeln!(out, "{session}")?;
                }
            }
            Rows::Profiles(profiles) => {
                if profiles.is_empty() {
                    writeln!(out, "No connected Chrome profiles.")?;
                }
                let cli_version =
                    Version::parse(env!("CARGO_PKG_VERSION")).expect("Cargo package version");
                for connection in profiles {
                    let id = &connection.profile.profile_id;
                    writeln!(out, "{id}")?;
                    match &connection.connection_version {
                        Some(running) if running.cmp_precedence(&cli_version).is_lt() => eprintln!(
                            "{id}: Chrome connection {running} is older than chromectl {cli_version}. Run `chromectl install`, then Reload chromectl in this Chrome profile."
                        ),
                        None => eprintln!(
                            "{id}: Running Chrome connection version unavailable. If you upgraded, run `chromectl install`, then Reload chromectl in this Chrome profile."
                        ),
                        _ => {}
                    }
                }
            }
        }
        for warning in &self.warnings {
            eprintln!("{}: {}", warning.profile_id, warning.message);
        }
        Ok(())
    }
}

pub(crate) fn runtime_error(json: bool, code: &str, message: &str) -> ExitCode {
    if json {
        let _ = write_json(&json!({"schema_version":1, "error":{"code":code, "message":message}}));
    } else {
        eprintln!("{code}: {message}");
    }
    ExitCode::FAILURE
}

pub(crate) fn run(method: &str, profile: Option<&str>, json: bool) -> ExitCode {
    match snapshot(method, profile) {
        Ok(snapshot) if snapshot.display(json).is_ok() => ExitCode::SUCCESS,
        Ok(_) => ExitCode::FAILURE,
        Err(problem) => {
            let (code, message) = problem.detail();
            runtime_error(json, code, message)
        }
    }
}
