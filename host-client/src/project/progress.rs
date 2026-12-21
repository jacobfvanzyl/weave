//! The sync engine reports only counters. Neither the presentation callback
//! nor this snapshot participates in checkpoints, authorization or launch.
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;
use std::time::Instant;

use anyhow::Result;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;

use super::Project;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Phase {
    Upload,
    Seal,
    Publish,
    Download,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Counters {
    pub phase: Phase,
    pub completed_files: u64,
    pub completed_bytes: u64,
    pub total_files: u64,
    pub total_bytes: u64,
    pub resumed_files: u64,
    pub resumed_bytes: u64,
}

#[derive(Default)]
struct Timings {
    first: Option<Instant>,
    last: Option<Counters>,
    latest: Option<Value>,
}

impl Timings {
    fn measure(&mut self, sample: Counters, now: Instant) -> Option<Value> {
        if self.last == Some(sample) {
            return None;
        }
        if self.last.is_none_or(|last| {
            last.phase != sample.phase
                || last.completed_bytes > sample.completed_bytes
                || last.completed_files > sample.completed_files
                || last.total_bytes != sample.total_bytes
        }) {
            self.first = Some(now);
        }
        self.last = Some(sample);
        let elapsed = now.duration_since(*self.first.get_or_insert(now));
        let fresh = sample.completed_bytes - sample.resumed_bytes;
        let rate = (fresh > 0 && elapsed >= Duration::from_millis(100))
            .then(|| (fresh as f64 / elapsed.as_secs_f64()).round() as u64)
            .filter(|n| *n > 0);
        let remaining = sample.total_bytes - sample.completed_bytes;
        let eta = rate.map(|n| remaining.div_ceil(n));
        let mut value = json!(sample);
        value["bytesPerSecond"] = json!(rate);
        value["etaSeconds"] = json!(eta);
        self.latest = Some(value.clone());
        Some(value)
    }
}

// Pathless, local-only diagnostics in --progress json. Logical bytes can
// include a resumed range or a reused file. Count actual request bodies
// separately, excluding headers, TLS and transport retries.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Wire {
    requests: u64,
    request_bytes: u64,
    binary_requests: u64,
    response_bytes: u64,
    binary_responses: u64,
}

/// Pathless totals across all local verification passes, not unique files.
#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LocalReads {
    pub scans: u64,
    pub hashed_files: u64,
    pub hashed_bytes: u64,
    pub reused_files: u64,
    pub reused_bytes: u64,
}

#[derive(Clone, Default)]
pub(super) struct Tracker {
    report: Option<fn(&Value)>,
    pub share: bool,
    timings: Arc<Mutex<Timings>>,
    wire: Arc<Mutex<Wire>>,
    local: Arc<Mutex<LocalReads>>,
}
impl Tracker {
    pub fn begin(&mut self, report: fn(&Value)) {
        self.report = Some(report);
        self.phase("preparing");
    }

    pub fn scanned(&self, reads: LocalReads) {
        if let Ok(mut total) = self.local.lock() {
            total.scans += reads.scans;
            total.hashed_files += reads.hashed_files;
            total.hashed_bytes += reads.hashed_bytes;
            total.reused_files += reads.reused_files;
            total.reused_bytes += reads.reused_bytes;
        }
    }

    pub fn sending(&self, size: usize, binary: bool) {
        if let Ok(mut w) = self.wire.lock() {
            w.requests += 1;
            w.request_bytes += size as u64;
            w.binary_requests += u64::from(binary);
        }
    }
    pub fn received(&self, size: usize, binary: bool) {
        if let Ok(mut w) = self.wire.lock() {
            w.response_bytes += size as u64;
            w.binary_responses += u64::from(binary);
        }
    }
    fn render(&self, report: fn(&Value), mut event: Value) {
        if let Ok(w) = self.wire.lock() {
            event["wire"] = json!(*w);
        }
        if let Ok(local) = self.local.lock()
            && local.scans > 0
        {
            event["local"] = json!(*local);
        }
        report(&event);
    }

    pub fn snapshot(&self) -> Option<Value> {
        if !self.share {
            return None;
        }
        self.timings.lock().ok()?.latest.clone()
    }

    pub fn phase(&self, phase: &str) {
        if let Some(report) = self.report {
            self.render(report, json!({"phase":phase}));
        }
    }

    // Only render the pathless counter fields. Never forward the command,
    // its output, or arbitrary fields from a Computer to the progress sink.
    pub fn computer(&self, copy: &Value) {
        if let Some(report) = self.report
            && matches!(copy["phase"].as_str(), Some("install" | "capture"))
            && copy["completedFiles"].is_u64()
            && copy["totalFiles"].is_u64()
        {
            let mut value = json!({"phase":copy["phase"]});
            for key in [
                "completedFiles",
                "completedBytes",
                "totalFiles",
                "totalBytes",
                "resumedFiles",
                "resumedBytes",
                "bytesPerSecond",
                "etaSeconds",
            ] {
                value[key] = json!(copy[key].as_u64());
            }
            report(&value);
        }
    }

    pub fn sample(&self, sample: Counters) -> Result<()> {
        ensure!(
            sample.resumed_files <= sample.completed_files
                && sample.completed_files <= sample.total_files
                && sample.total_files <= 262144
                && sample.resumed_bytes <= sample.completed_bytes
                && sample.completed_bytes <= sample.total_bytes
                && sample.total_bytes <= 64 << 30,
            "Invalid sync progress."
        );
        if let Some(report) = self.report {
            let value = self
                .timings
                .lock()
                .ok()
                .and_then(|mut t| t.measure(sample, Instant::now()));
            if let Some(v) = value {
                self.render(report, v);
            }
        }
        Ok(())
    }
}

impl Project {
    // A final observation can be lost. The local receipt remains definitive.
    // Never turn a successful operation into a retry for a reporting failure.
    pub(super) async fn report(&self, phase: &str) {
        self.tracker.phase(phase);
        if self.tracker.share {
            let mut snapshot = self.tracker.snapshot().unwrap_or_else(|| {
                json!({
                    "completedBytes":0,"completedFiles":0,"resumedBytes":0,"resumedFiles":0,
                    "totalFiles":null,"totalBytes":null,"bytesPerSecond":null,"etaSeconds":null
                })
            });
            snapshot["phase"] = json!(phase);
            let _ = tokio::time::timeout(
                Duration::from_secs(4),
                self.post(json!({
                    "project":self.id,"request":{"kind":"report"},"progress":snapshot
                })),
            )
            .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimates_ignore_recovered_bytes_and_duplicate_samples() {
        let first = Instant::now();
        let mut clock = Timings::default();
        let mut sample = Counters {
            phase: Phase::Upload,
            completed_files: 8,
            completed_bytes: 9000,
            total_files: 10,
            total_bytes: 10_000,
            resumed_files: 8,
            resumed_bytes: 9000,
        };
        assert!(clock.measure(sample, first).unwrap()["etaSeconds"].is_null());
        assert!(
            clock
                .measure(sample, first + Duration::from_secs(1))
                .is_none()
        );
        sample.completed_bytes += 400;
        let value = clock
            .measure(sample, first + Duration::from_secs(2))
            .unwrap();
        assert_eq!(value["bytesPerSecond"], 200);
        assert_eq!(value["etaSeconds"], 3);
        sample.phase = Phase::Download;
        assert!(
            clock
                .measure(sample, first + Duration::from_secs(3))
                .unwrap()["bytesPerSecond"]
                .is_null()
        );
    }
}
