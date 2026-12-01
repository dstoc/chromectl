use crate::{
    query::{self, Problem},
    transport,
};
use serde_json::{Value, json};
use std::{process::ExitCode, time::Instant};

fn target(reference: &str) -> Option<(&str, i32)> {
    let (profile, tab) = reference.split_once('.')?;
    if !transport::valid_profile(profile) || !matches!(tab.as_bytes().first(), Some(b'1'..=b'9')) {
        return None;
    }
    Some((profile, tab.parse().ok()?))
}

fn activate(reference: &str) -> Result<Value, Problem> {
    let (profile, tab_id) = target(reference).ok_or(Problem::NotConnected)?;
    let reply = transport::call(
        profile,
        "focus",
        json!({"tab_id":tab_id}),
        Instant::now() + query::REQUEST_TIMEOUT,
    )?;
    if let Some(error) = reply.get("error") {
        if !error["message"].is_string() {
            return Err(Problem::Unavailable);
        }
        return Err(match error["code"].as_str() {
            Some("stale_target" | "not_connected") => Problem::NotConnected,
            Some("timeout") => Problem::Timeout,
            _ => Problem::Unavailable,
        });
    }
    let result = &reply["result"];
    if result["tab_activated"] != true {
        return Err(Problem::Unavailable);
    }
    let requested = result["window_focus_requested"]
        .as_bool()
        .ok_or(Problem::Unavailable)?;
    let mut warnings = Vec::new();
    if !requested {
        warnings.push(json!({
            "profile_id":profile,
            "code":"window_focus_failed",
            "message":"Chrome activated the tab but could not complete the window-focus request."
        }));
    }
    Ok(json!({
        "schema_version":1,
        "tab_activated":true,
        "window_focus_requested":requested,
        "warnings":warnings
    }))
}

pub(crate) fn run(reference: &str) -> ExitCode {
    match activate(reference) {
        Ok(outcome) if query::write_json(&outcome).is_ok() => ExitCode::SUCCESS,
        Ok(_) => ExitCode::FAILURE,
        Err(problem) => {
            let (code, message) = match problem {
                Problem::NotConnected => ("stale_target", "The tab reference is no longer valid."),
                other => other.detail(),
            };
            query::runtime_error(true, code, message)
        }
    }
}
