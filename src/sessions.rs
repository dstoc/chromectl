use crate::{
    query::{self, Problem},
    transport,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, fmt, num::NonZeroU32, process::ExitCode, time::Instant};

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Tab,
    Window,
}

#[derive(Deserialize, Serialize)]
struct Details {
    kind: Kind,
    last_modified_s: u64,
    #[serde(deserialize_with = "Option::deserialize")]
    title: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    url: Option<String>,
    tab_count: NonZeroU32,
}

#[derive(Deserialize)]
struct Entry {
    key: String,
    #[serde(flatten)]
    details: Details,
}

#[derive(Deserialize)]
struct Recent {
    sessions: Vec<Entry>,
}

#[derive(Serialize)]
pub(crate) struct Session {
    session_ref: String,
    profile_id: String,
    profile_label: Option<String>,
    #[serde(flatten)]
    details: Details,
}

impl Session {
    pub(crate) fn last_modified_s(&self) -> u64 {
        self.details.last_modified_s
    }
}

impl fmt::Display for Session {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.details.kind {
            Kind::Tab => write!(
                out,
                "{}\ttab\t{}\t{}",
                self.session_ref,
                self.details
                    .title
                    .as_deref()
                    .unwrap_or_default()
                    .escape_debug(),
                self.details
                    .url
                    .as_deref()
                    .unwrap_or_default()
                    .escape_debug()
            ),
            Kind::Window => write!(
                out,
                "{}\twindow\t{} tabs",
                self.session_ref, self.details.tab_count
            ),
        }
    }
}

pub(crate) fn recent(profile: &str, deadline: Instant) -> Result<Vec<Session>, Problem> {
    let result = query::request(profile, "recent", json!({}), deadline)?;
    let recent: Recent = serde_json::from_value(result).map_err(|_| Problem::Unavailable)?;
    // Chrome caps getRecentlyClosed at 25 top-level entries per profile.
    if recent.sessions.len() > 25 {
        return Err(Problem::Unavailable);
    }
    let mut keys = HashSet::new();
    let mut sessions = Vec::with_capacity(recent.sessions.len());
    for entry in recent.sessions {
        let details = entry.details;
        let valid_kind = match details.kind {
            Kind::Tab => details.tab_count.get() == 1,
            Kind::Window => details.title.is_none() && details.url.is_none(),
        };
        if !valid_kind
            || details.last_modified_s > (1 << 53) - 1
            || !transport::valid_session_key(&entry.key)
        {
            return Err(Problem::Unavailable);
        }
        let session_ref = format!("s1.{profile}.{}", entry.key);
        if !keys.insert(entry.key) {
            return Err(Problem::Unavailable);
        }
        sessions.push(Session {
            session_ref,
            profile_id: profile.to_owned(),
            profile_label: None,
            details,
        });
    }
    Ok(sessions)
}

fn target(reference: &str) -> Option<(&str, &str)> {
    let (profile, key) = reference.strip_prefix("s1.")?.split_once('.')?;
    (transport::valid_profile(profile) && transport::valid_session_key(key))
        .then_some((profile, key))
}

fn restore_once(reference: &str) -> Result<Value, Problem> {
    let (profile, key) = target(reference).ok_or(Problem::NotConnected)?;
    let result = query::request(
        profile,
        "restore",
        json!({"key":key}),
        Instant::now() + query::REQUEST_TIMEOUT,
    )?;
    #[derive(Deserialize)]
    struct Restored {
        restored: bool,
        kind: Kind,
    }
    let result: Restored = serde_json::from_value(result).map_err(|_| Problem::Unavailable)?;
    if !result.restored {
        return Err(Problem::Unavailable);
    }
    Ok(json!({"schema_version":1,"restored":true,"kind":result.kind}))
}

pub(crate) fn restore(reference: &str) -> ExitCode {
    match restore_once(reference) {
        Ok(outcome) if query::write_json(&outcome).is_ok() => ExitCode::SUCCESS,
        Ok(_) => ExitCode::FAILURE,
        Err(problem) => {
            let (code, message) = match problem {
                Problem::NotConnected => {
                    ("stale_target", "The session reference is no longer valid.")
                }
                other => other.detail(),
            };
            query::runtime_error(true, code, message)
        }
    }
}
