//! Outbound APNs only. Never propagate HTTP errors (their URL includes the
//! device token), provider bodies or authorization headers into diagnostics.
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use p256::ecdsa::Signature;
use p256::ecdsa::SigningKey;
use p256::ecdsa::signature::Signer as _;
use p256::pkcs8::DecodePrivateKey as _;
use reqwest::Client;
use reqwest::header::RETRY_AFTER;
use serde::Deserialize;
use serde_json::json;
use weave_host_protocol::dispatcher::PushKey;
use zeroize::Zeroizing;

use super::Sender;
use super::TOPIC;
use crate::store::push::Outcome;
use crate::store::push::Target;

pub(super) fn sign(key: &PushKey, now: u64) -> Option<Zeroizing<String>> {
    for id in [&key.team_id, &key.key_id] {
        if id.len() != 10
            || !id
                .bytes()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        {
            return None;
        }
    }
    let signer = SigningKey::from_pkcs8_pem(&key.private_key).ok()?;
    let header = URL_SAFE_NO_PAD.encode(json!({"alg":"ES256","kid":key.key_id}).to_string());
    let body = URL_SAFE_NO_PAD.encode(json!({"iss":key.team_id,"iat":now / 1000}).to_string());
    let input = format!("{header}.{body}");
    let signature: Signature = signer.try_sign(input.as_bytes()).ok()?;
    Some(Zeroizing::new(format!(
        "{input}.{}",
        URL_SAFE_NO_PAD.encode(signature.to_bytes())
    )))
}

fn payload(item: &str) -> String {
    json!({"aps":{"alert":{"title":"Weave","body":"A request is waiting."},"sound":"default"},"item":item}).to_string()
}

#[derive(Deserialize, Default)]
struct Failure {
    #[serde(default)]
    reason: String,
    timestamp: Option<u64>,
}

fn retry(attempt: u32) -> u64 {
    5_000 << attempt.saturating_sub(1).min(6)
}

fn classify(status: u16, failure: Failure, attempt: u32, retry_after: u64) -> Outcome {
    match (status, failure.reason.as_str()) {
        (200, _) => Outcome::Accepted,
        (410, _) => Outcome::Invalid(failure.timestamp),
        (400, "BadDeviceToken" | "DeviceTokenNotForTopic") => Outcome::Invalid(None),
        (429, "TooManyProviderTokenUpdates") => Outcome::Throttled(retry_after.max(20 * 60_000)),
        (429, _) => Outcome::Throttled(retry_after.max(60_000).max(retry(attempt))),
        (500..=599, _) => Outcome::Retry(retry_after.max(15 * 60_000)),
        (403, "ExpiredProviderToken") => Outcome::ExpiredBearer,
        _ => Outcome::Rejected,
    }
}

pub(super) struct Apple(Client);

impl Apple {
    pub(super) fn new() -> Option<Self> {
        Client::builder()
            .https_only(true)
            .http2_prior_knowledge()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(20))
            .build()
            .ok()
            .map(Self)
    }

    fn request(&self, item: &str, target: &Target, jwt: &str) -> reqwest::RequestBuilder {
        let host = if target.sandbox {
            "api.sandbox.push.apple.com"
        } else {
            "api.push.apple.com"
        };
        self.0
            .post(format!("https://{host}/3/device/{}", target.token))
            .bearer_auth(jwt)
            .header("apns-topic", TOPIC)
            .header("apns-push-type", "alert")
            .header("apns-priority", "10")
            .header("apns-collapse-id", item)
            .header("apns-expiration", (target.expires / 1000).to_string())
            .header("content-type", "application/json")
            .body(payload(item))
    }
}

impl Sender for Apple {
    async fn send(&self, item: &str, target: &Target, jwt: &str) -> Outcome {
        let Ok(response) = self.request(item, target, jwt).send().await else {
            // The request may have reached Apple. Reuse the opaque collapse ID.
            return Outcome::Retry(retry(target.attempt));
        };
        let status = response.status().as_u16();
        if status == 200 {
            return Outcome::Accepted;
        }
        let delay = response
            .headers()
            .get(RETRY_AFTER)
            .and_then(|header| header.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0)
            .saturating_mul(1000);
        let failure = response
            .bytes()
            .await
            .ok()
            .and_then(|body| serde_json::from_slice(&body).ok())
            .unwrap_or_default();
        classify(status, failure, target.attempt, delay)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visible_alert_contains_only_generic_text_and_an_opaque_reference() {
        let apple = Apple::new().expect("HTTP/2 client");
        for sandbox in [true, false] {
            let target = Target {
                token: "ac01".into(),
                sandbox,
                expires: 1_234_567,
                attempt: 1,
                registered: 0,
            };
            let request = apple
                .request("i-123", &target, "test-bearer")
                .build()
                .expect("request");
            let host = if sandbox {
                "api.sandbox.push.apple.com"
            } else {
                "api.push.apple.com"
            };
            assert_eq!(request.url().host_str(), Some(host));
            assert_eq!(request.url().path(), "/3/device/ac01");
            let headers = request.headers();
            assert!(headers["authorization"].is_sensitive());
            assert_eq!(headers["apns-topic"], TOPIC);
            assert_eq!(headers["apns-push-type"], "alert");
            assert_eq!(headers["apns-priority"], "10");
            assert_eq!(headers["apns-collapse-id"], "i-123");
            assert_eq!(headers["apns-expiration"], "1234");
            let body = request
                .body()
                .and_then(reqwest::Body::as_bytes)
                .expect("JSON");
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(body).expect("payload"),
                json!({"aps":{"alert":{"title":"Weave","body":"A request is waiting."},"sound":"default"},"item":"i-123"})
            );
        }
    }

    #[test]
    fn provider_errors_have_distinct_retry_and_invalidation_rules() {
        let response = |status, reason: &str, after| {
            classify(
                status,
                Failure {
                    reason: reason.into(),
                    timestamp: Some(5000),
                },
                1,
                after,
            )
        };
        assert_eq!(
            response(410, "Unregistered", 0),
            Outcome::Invalid(Some(5000))
        );
        assert_eq!(response(400, "BadDeviceToken", 0), Outcome::Invalid(None));
        assert_eq!(response(400, "BadTopic", 0), Outcome::Rejected);
        assert_eq!(
            response(403, "ExpiredProviderToken", 0),
            Outcome::ExpiredBearer
        );
        assert_eq!(
            response(429, "TooManyRequests", 75_000),
            Outcome::Throttled(75_000)
        );
        assert_eq!(
            response(429, "TooManyProviderTokenUpdates", 0),
            Outcome::Throttled(1_200_000)
        );
        assert_eq!(response(503, "Shutdown", 5_000), Outcome::Retry(900_000));
    }
}
