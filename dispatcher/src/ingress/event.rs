//! Verify the unmodified request before parsing any provider data.
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hmac::Hmac;
use hmac::Mac as _;
use hyper::HeaderMap;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use sha2::Digest as _;
use sha2::Sha256;
use weave_host_protocol::ingress::Source;
use zeroize::Zeroizing;

use super::Reject;

type Signature = Hmac<Sha256>;

pub(crate) fn secret(source: &Source, text: String) -> Result<Zeroizing<Vec<u8>>, &'static str> {
    let text = Zeroizing::new(text);
    let key = Zeroizing::new(match source {
        Source::Github { .. } => text.as_bytes().to_vec(),
        Source::Standard => STANDARD
            .decode(
                text.strip_prefix("whsec_")
                    .ok_or("Expected a whsec_ key.")?,
            )
            .map_err(|_| "Expected a base64 Standard Webhooks key.")?,
    });
    if !(16..=512).contains(&key.len()) {
        return Err("Choose a signing secret of 16–512 bytes.");
    }
    Ok(key)
}

pub(super) fn header<'a>(headers: &'a HeaderMap, key: &str) -> Result<&'a str, Reject> {
    let mut all = headers.get_all(key).iter();
    let value = all
        .next()
        .and_then(|v| v.to_str().ok())
        .ok_or(Reject::Invalid)?;
    if all.next().is_some() || value.is_empty() || value.len() > 1024 {
        return Err(Reject::Invalid);
    }
    Ok(value)
}

pub(super) fn verify(
    source: &Source,
    key: &[u8],
    headers: &HeaderMap,
    raw: &[u8],
    received: u64,
) -> Result<String, Reject> {
    let mut mac = Signature::new_from_slice(key).map_err(|_| Reject::Invalid)?;
    let github = matches!(source, Source::Github { .. });
    let id = header(
        headers,
        if github {
            "x-github-delivery"
        } else {
            "webhook-id"
        },
    )?;
    if id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(Reject::Invalid);
    }
    if github {
        let hex = header(headers, "x-hub-signature-256")?
            .strip_prefix("sha256=")
            .ok_or(Reject::Signature)?;
        if hex.len() != 64 || !hex.bytes().all(|v| v.is_ascii_hexdigit()) {
            return Err(Reject::Signature);
        }
        let mut bytes = [0; 32];
        for (i, byte) in bytes.iter_mut().enumerate() {
            *byte =
                u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).map_err(|_| Reject::Signature)?;
        }
        mac.update(raw);
        mac.verify_slice(&bytes).map_err(|_| Reject::Signature)?;
    } else {
        let timestamp = header(headers, "webhook-timestamp")?;
        let at = timestamp.parse::<u64>().map_err(|_| Reject::Invalid)?;
        if received.abs_diff(at.saturating_mul(1000)) > 300_000 {
            return Err(Reject::Signature);
        }
        mac.update(id.as_bytes());
        mac.update(b".");
        mac.update(timestamp.as_bytes());
        mac.update(b".");
        mac.update(raw);
        let valid = header(headers, "webhook-signature")?
            .split_ascii_whitespace()
            .filter_map(|s| s.strip_prefix("v1,"))
            .filter_map(|s| STANDARD.decode(s).ok())
            .any(|bytes| mac.clone().verify_slice(&bytes).is_ok());
        if !valid {
            return Err(Reject::Signature);
        }
    }
    Ok(id.to_owned())
}

/// A provider ID, a logical event and an ordering key have different lifetimes.
/// Keep only the selected fields for delivery and deliberate replay.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Event {
    pub id: String,
    pub kind: String,
    pub subject: String,
    pub version: u64,
    pub occurred: u64,
    pub data: Value,
}

fn string<'a>(data: &'a Value, key: &str) -> Result<&'a str, Reject> {
    data[key]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 256)
        .ok_or(Reject::Invalid)
}

pub(crate) fn revision(sha: &str) -> bool {
    sha.len() == 40 && sha.bytes().all(|c| c.is_ascii_hexdigit())
}

pub(crate) fn timestamp(value: &str) -> Result<u64, Reject> {
    value
        .parse::<jiff::Timestamp>()
        .ok()
        .and_then(|t| u64::try_from(t.as_millisecond()).ok())
        .ok_or(Reject::Invalid)
}

impl Event {
    pub(crate) fn parse(
        source: &Source,
        delivery: &str,
        data: &Value,
        at: u64,
    ) -> Result<Self, Reject> {
        match source {
            Source::Standard => {
                let kind = string(data, "type")?;
                let body = data.get("data").ok_or(Reject::Invalid)?;
                let subject = data
                    .get("subject")
                    .map(|_| string(data, "subject"))
                    .transpose()?
                    .unwrap_or(kind);
                let occurred = data
                    .get("timestamp")
                    .map(|_| timestamp(string(data, "timestamp")?))
                    .transpose()?
                    .unwrap_or(at);
                Ok(Self {
                    id: delivery.into(),
                    kind: kind.into(),
                    subject: subject.into(),
                    version: occurred,
                    occurred,
                    data: body.clone(),
                })
            }
            Source::Github {
                repository,
                repository_id,
            } => {
                let repo = &data["repository"];
                if repo["id"].as_u64() != Some(*repository_id)
                    || !repository.eq_ignore_ascii_case(string(repo, "full_name")?)
                {
                    return Err(Reject::Source);
                }
                // The event header and delivery GUID aren't signed by GitHub.
                // Infer the type and dedupe key from the authenticated body.
                if let Some(run) = data.get("check_run") {
                    if data["action"] == "completed" {
                        return Self::check(*repository_id, repository, run);
                    }
                } else if let (Some(reference), Some(after)) =
                    (data["ref"].as_str(), data["after"].as_str())
                {
                    if !revision(after) || reference.len() > 256 {
                        return Err(Reject::Invalid);
                    }
                    let before = string(data, "before")?;
                    if !revision(before) {
                        return Err(Reject::Invalid);
                    }
                    // A push can move a ref to a very old commit. Author
                    // time says nothing about the age of the push.
                    let occurred = repo["pushed_at"]
                        .as_u64()
                        .map(|seconds| seconds.saturating_mul(1000))
                        .unwrap_or(at);
                    return Ok(Self {
                        id: format!("push:{repository_id}:{reference}:{before}:{after}"),
                        kind: "push".into(),
                        subject: reference.into(),
                        version: occurred,
                        occurred,
                        data: json!({"repository":repository,"ref":reference,"sha":after}),
                    });
                }
                let digest = Sha256::digest(data.to_string().as_bytes());
                Ok(Self {
                    id: format!("ignored:{digest:x}"),
                    kind: "ignored".into(),
                    subject: String::new(),
                    version: 0,
                    occurred: at,
                    data: Value::Null,
                })
            }
        }
    }

    /// The webhook and the provider's API use the same resource identity.
    pub(crate) fn check(repository_id: u64, repository: &str, run: &Value) -> Result<Self, Reject> {
        let id = run["id"].as_u64().ok_or(Reject::Invalid)?;
        let sha = string(run, "head_sha")?;
        let name = string(run, "name")?;
        if !revision(sha) || run["status"] != "completed" {
            return Err(Reject::Invalid);
        }
        let conclusion = string(run, "conclusion")?;
        let occurred = timestamp(string(run, "completed_at")?)?;
        let version = run["started_at"]
            .as_str()
            .map(timestamp)
            .transpose()?
            .unwrap_or(occurred);
        let app = run["app"]["id"].as_u64().ok_or(Reject::Invalid)?;
        let pr = run["pull_requests"]
            .as_array()
            .filter(|prs| prs.len() == 1)
            .and_then(|prs| prs[0]["number"].as_u64());
        let branch = run["check_suite"]["head_branch"]
            .as_str()
            .filter(|s| s.len() <= 256);
        let scope = pr
            .map(|v| format!("pr/{v}"))
            .or_else(|| branch.map(str::to_owned))
            .unwrap_or_else(|| sha.to_owned());
        Ok(Self {
            id: format!("check:{repository_id}:{id}:{sha}:{occurred}:{conclusion}"),
            kind: if conclusion == "failure" {
                "check_run.failed"
            } else {
                "check_run.completed"
            }
            .into(),
            subject: json!([repository_id, scope, app, name]).to_string(),
            version,
            occurred,
            data: json!({"repository":repository,"repositoryId":repository_id,"checkId":id,"sha":sha,
                        "name":name,"conclusion":conclusion,"pr":pr,"branch":branch,"app":app}),
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    #[test]
    fn githubs_published_signature() {
        let source = Source::Github {
            repository: "acme/ui".into(),
            repository_id: 1,
        };
        let mut h = HeaderMap::new();
        h.insert("x-github-delivery", "example".parse().unwrap());
        h.insert(
            "x-hub-signature-256",
            "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"
                .parse()
                .unwrap(),
        );
        let key = b"It's a Secret to Everybody";
        assert_eq!(
            verify(&source, key, &h, b"Hello, World!", 0),
            Ok("example".into())
        );
        h.append("x-github-delivery", "other".parse().unwrap());
        assert_eq!(
            verify(&source, key, &h, b"Hello, World!", 0),
            Err(Reject::Invalid)
        );
    }
}
