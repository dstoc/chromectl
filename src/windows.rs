use crate::{
    query::{self, Problem},
    transport,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{collections::HashSet, num::NonZeroU16, time::Instant};

#[derive(Deserialize, Serialize)]
struct Dimensions {
    width: NonZeroU16,
    height: NonZeroU16,
}

#[derive(Deserialize)]
struct ObservedWindow {
    window_id: i32,
    key: String,
    focused: bool,
    // A missing or invalid size discards only this optional pair.
    #[serde(flatten)]
    dimensions: Option<Dimensions>,
}

#[derive(Deserialize)]
struct Observation {
    focus_epoch: String,
    windows: Vec<ObservedWindow>,
}

#[derive(Serialize)]
struct Window {
    window_id: i32,
    window_ref: String,
    focused: bool,
    #[serde(flatten)]
    dimensions: Option<Dimensions>,
}

#[derive(Serialize)]
pub(crate) struct Profile {
    profile_id: String,
    focus_epoch: String,
    windows: Vec<Window>,
}

pub(crate) fn reference(profile: &str, key: &str) -> Option<String> {
    transport::valid_uuid_v4(key).then(|| format!("w1.{profile}.{key}"))
}

pub(crate) fn read(profile: &str, deadline: Instant) -> Result<Vec<Profile>, Problem> {
    let result = query::request(profile, "windows", json!({}), deadline)?;
    let observed: Observation = serde_json::from_value(result).map_err(|_| Problem::Unavailable)?;
    if !transport::valid_uuid_v4(&observed.focus_epoch) {
        return Err(Problem::Unavailable);
    }
    let mut ids = HashSet::new();
    let mut keys = HashSet::new();
    let mut windows = Vec::with_capacity(observed.windows.len());
    for observed_window in observed.windows {
        let window_ref = reference(profile, &observed_window.key).ok_or(Problem::Unavailable)?;
        if observed_window.window_id <= 0
            || !ids.insert(observed_window.window_id)
            || !keys.insert(observed_window.key)
        {
            return Err(Problem::Unavailable);
        }
        windows.push(Window {
            window_id: observed_window.window_id,
            window_ref,
            focused: observed_window.focused,
            dimensions: observed_window.dimensions,
        });
    }
    windows.sort_unstable_by_key(|window| window.window_id);
    Ok(vec![Profile {
        profile_id: profile.to_owned(),
        focus_epoch: observed.focus_epoch,
        windows,
    }])
}
