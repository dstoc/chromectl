use crate::{
    query::{self, Problem},
    transport,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, fmt, process::ExitCode, time::Instant};

#[derive(Deserialize, Serialize)]
struct Details {
    device_name: String,
    title: String,
    url: String,
    last_modified_s: u64,
}

#[derive(Deserialize)]
struct Entry {
    key: String,
    #[serde(flatten)]
    details: Details,
}

#[derive(Deserialize)]
struct Listing {
    tabs: Vec<Entry>,
}

#[derive(Serialize)]
pub(crate) struct Tab {
    synced_tab_ref: String,
    profile_id: String,
    profile_label: Option<String>,
    #[serde(flatten)]
    details: Details,
}

impl Tab {
    pub(crate) fn last_modified_s(&self) -> u64 {
        self.details.last_modified_s
    }
}

impl fmt::Display for Tab {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            out,
            "{}\t{}\t{}\t{}",
            self.synced_tab_ref,
            self.details.device_name.escape_debug(),
            self.details.title.escape_debug(),
            self.details.url.escape_debug()
        )
    }
}

fn web_url(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    (scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http"))
        && !authority.is_empty()
        && !authority.starts_with(':')
        && !authority.contains('@')
        && !url
            .chars()
            .any(|c| c.is_whitespace() || c.is_ascii_control() || c == '\\')
}

pub(crate) fn list(profile: &str, deadline: Instant) -> Result<Vec<Tab>, Problem> {
    // The native frame bounds the entire response from this profile, including all tabs.
    let result = query::request(profile, "synced_tabs", json!({}), deadline)?;
    let response: Listing = serde_json::from_value(result).map_err(|_| Problem::Unavailable)?;
    let mut tabs = Vec::with_capacity(response.tabs.len());
    let mut keys = HashSet::new();
    for Entry { key, details } in response.tabs {
        if !transport::valid_uuid_v4(&key)
            || !web_url(&details.url)
            || details.last_modified_s > (1 << 53) - 1
        {
            return Err(Problem::Unavailable);
        }
        let synced_tab_ref = format!("d1.{profile}.{key}");
        if !keys.insert(key) {
            return Err(Problem::Unavailable);
        }
        tabs.push(Tab {
            synced_tab_ref,
            profile_id: profile.to_owned(),
            profile_label: None,
            details,
        });
    }
    Ok(tabs)
}

fn open_once(reference: &str) -> Result<Value, Problem> {
    let (profile, key) = reference
        .strip_prefix("d1.")
        .and_then(|s| s.split_once('.'))
        .filter(|(profile, key)| transport::valid_profile(profile) && transport::valid_uuid_v4(key))
        .ok_or(Problem::NotConnected)?;
    let result = query::request(
        profile,
        "open_synced",
        json!({"key": key}),
        Instant::now() + query::REQUEST_TIMEOUT,
    )?;
    if result["opened"] != true {
        return Err(Problem::Unavailable);
    }
    Ok(json!({"schema_version":1,"opened":true}))
}

pub(crate) fn open(reference: &str) -> ExitCode {
    match open_once(reference) {
        Ok(result) if query::write_json(&result).is_ok() => ExitCode::SUCCESS,
        Ok(_) => ExitCode::FAILURE,
        Err(problem) => {
            let (code, message) = match problem {
                Problem::NotConnected => (
                    "stale_target",
                    "The synced tab reference is no longer valid.",
                ),
                other => other.detail(),
            };
            query::runtime_error(true, code, message)
        }
    }
}
