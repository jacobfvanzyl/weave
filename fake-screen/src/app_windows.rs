//! Retained windows are helper state, independent of capture threads. Tests can
//! delay a stage or its acknowledgement without blocking lists or safe releases.

use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;

use serde_json::Value;
use serde_json::json;

use super::REPLY;
use super::STUBBORN;
use super::send;

#[derive(Default)]
pub(super) struct AppWindows {
    kept: HashMap<u32, (u32, String)>,
    used: HashSet<String>,
    pending: Vec<Pending>,
    returning: Vec<(u32, u32)>,
}

struct Pending {
    request: u32,
    window: u32,
    pid: u32,
    binding: String,
    late: bool,
}

fn flag(dir: Option<&Path>, name: &str) -> bool {
    dir.is_some_and(|dir| dir.join(name).exists())
}

pub(super) fn owner(dir: Option<&Path>, id: u32) -> u32 {
    if flag(dir, &format!("{id}.changed")) {
        5000 + id
    } else if flag(dir, "same-app") {
        4001
    } else {
        4000 + id
    }
}

impl AppWindows {
    pub(super) fn list(&mut self, dir: Option<&Path>, window: u32, item: &mut Value) -> bool {
        if flag(dir, &format!("{window}.close")) {
            self.kept.remove(&window);
            return false;
        }
        if let Some((pid, binding)) = self.kept.get(&window) {
            if *pid != owner(dir, window) {
                self.kept.remove(&window);
            } else if !flag(dir, &format!("{window}.nobinding")) {
                item["binding"] = json!(binding);
            }
        }
        true
    }

    pub(super) fn allows_start(&self, order: &Value) -> bool {
        let Some(window) = order["window"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
        else {
            return false;
        };
        match self.kept.get(&window) {
            Some((pid, binding)) => {
                order["virtualDisplay"] == true
                    && order["pid"] == *pid
                    && order["binding"].as_str() == Some(binding)
            }
            None => order.get("binding").is_none(),
        }
    }

    pub(super) fn change(
        &mut self,
        dir: Option<&Path>,
        request: u32,
        window: u32,
        order: &Value,
        note: &impl Fn(&str),
    ) {
        let binding = order["binding"].as_str().unwrap_or_default();
        let operation = order["type"].as_str().unwrap_or_default();
        let pid = order["pid"]
            .as_u64()
            .and_then(|pid| u32::try_from(pid).ok())
            .unwrap_or_default();
        // Tests can withdraw a delay or revoke access as soon as they see this
        // line. Publish it only once the move or release has been decided.
        let decided = || note(&format!("{operation} {window} {pid} {binding}"));
        let marked = |name: &str| flag(dir, &format!("{window}.{name}"));
        let target = (pid, binding.to_owned());
        let response = if window == 0
            || window > STUBBORN
            || pid == 0
            || binding.len() != 32
            || !binding
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || order.as_object().is_none_or(|object| object.len() != 5)
            || flag(dir, "no-app-windows")
        {
            json!({"code":2,"error":"Invalid window request."})
        } else if operation == "releaseWindow" {
            if marked("rejectrelease") {
                json!({"code":1,"error":"The fake could not restore the window yet."})
            } else {
                if self.kept.get(&window) == Some(&target) {
                    self.kept.remove(&window);
                }
                if marked("delayrelease") {
                    self.returning.push((window, request));
                    decided();
                    return;
                }
                json!({"ok":true})
            }
        } else if flag(dir, "denied") {
            json!({"code":3,"error":"Screen Recording denied."})
        } else if pid != owner(dir, window)
            || marked("close")
            || self.used.contains(binding) && self.kept.get(&window) != Some(&target)
        {
            json!({"code":4,"error":"This window is gone."})
        } else if marked("rejectkeep")
            || flag(dir, "noaccessibility")
            || self
                .kept
                .get(&window)
                .is_some_and(|existing| *existing != target)
        {
            json!({"code":1,"error":"The fake refused to move this window."})
        } else {
            self.used.insert(binding.to_owned());
            let late = marked("latekeep");
            if !late {
                self.kept.insert(window, target);
            }
            if late || marked("delaykeep") {
                self.pending.push(Pending {
                    request,
                    window,
                    pid,
                    binding: binding.to_owned(),
                    late,
                });
                decided();
                return;
            }
            if marked("badkeep") {
                json!({"ok":"maybe"})
            } else {
                json!({"ok":true})
            }
        };
        decided();
        send(request, REPLY, response.to_string().as_bytes());
    }

    pub(super) fn finish_pending(&mut self, dir: Option<&Path>) {
        self.returning.retain(|(window, request)| {
            if flag(dir, &format!("{window}.delayrelease")) {
                return true;
            }
            send(*request, REPLY, br#"{"ok":true}"#);
            false
        });
        self.pending.retain(|pending| {
            let delay = if pending.late {
                "latekeep"
            } else {
                "delaykeep"
            };
            if flag(dir, &format!("{}.{delay}", pending.window)) {
                return true;
            }
            if pending.late {
                self.kept
                    .insert(pending.window, (pending.pid, pending.binding.clone()));
            }
            send(pending.request, REPLY, br#"{"ok":true}"#);
            false
        });
    }

    pub(super) fn shutdown(&self, note: &impl Fn(&str)) {
        for window in self.kept.keys() {
            note(&format!("restored {window}"));
        }
    }
}
