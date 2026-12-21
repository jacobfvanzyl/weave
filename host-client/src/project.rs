//! Authenticated file transfer for a named Project. Paired devices sign each
//! page. The local worktree helper uses separate upload and run proofs.
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::time::Duration;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::Client;
use reqwest::Url;
use reqwest::header::HeaderValue;
use reqwest::redirect::Policy;
use serde_json::Value;
use serde_json::json;
use sha2::Digest as _;
use sha2::Sha256;

use crate::carry::Via;
use crate::download::endpoint;
use crate::download::valid_project;
use crate::paired::now_ms;

#[cfg(all(unix, not(target_os = "ios")))]
pub mod folder;
pub mod ledger;
mod progress;
pub mod sync;
mod upload;
mod wire;

pub fn hash(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data.as_ref()))
}

#[derive(Clone)]
enum Authority {
    Device(Box<Via>),
    Worktree(HeaderValue),
    Run(HeaderValue),
}

#[derive(Clone)]
pub struct Project {
    authority: Authority,
    client: Client,
    url: Url,
    id: String,
    binding: String,
    packed: bool,
    reuse: bool,
    binary: Arc<AtomicBool>,
    direct: Option<Arc<upload::Session>>,
    tracker: progress::Tracker,
}

impl Project {
    pub fn paired(id: &str) -> Result<Self> {
        let paired = crate::paired::load()?.context("Pair with the cloud Dispatcher first.")?;
        let via = Via::Paired {
            url: paired.url,
            dispatcher_id: paired.dispatcher_id,
            device_id: paired.device_id,
            key: crate::paired::key()?,
        };
        Self::new(&via, id)
    }
    pub fn new(via: &Via, id: &str) -> Result<Self> {
        ensure!(
            valid_project(id),
            "Choose a Project ID from weave projects."
        );
        let Via::Paired {
            url,
            dispatcher_id,
            device_id,
            ..
        } = via
        else {
            bail!("Choose a paired cloud Project.")
        };
        let mut url = endpoint(url)?;
        url.set_path("/project/files");
        let binding = hash(
            json!([
                "weave-project-v1",
                url.as_str(),
                dispatcher_id,
                device_id.as_str(),
                id
            ])
            .to_string(),
        );
        Self::connect(Authority::Device(Box::new(via.clone())), url, id, binding)
    }

    fn connect(authority: Authority, url: Url, id: &str, binding: String) -> Result<Self> {
        let client = Client::builder()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(90))
            .http2_adaptive_window(true)
            .build()?;
        Ok(Self {
            client,
            authority,
            url,
            id: id.to_owned(),
            binding,
            packed: false,
            reuse: false,
            binary: Arc::default(),
            direct: None,
            tracker: progress::Tracker::default(),
        })
    }
    /// A long transfer must not outlive the pairing which approved it.
    fn still_paired(&self) -> Result<()> {
        let Authority::Device(via) = &self.authority else {
            bail!("Sync requires a paired device.")
        };
        let current = crate::paired::load()?.context("This Mac is no longer paired.")?;
        ensure!(
            matches!(via.as_ref(),Via::Paired{url,dispatcher_id,device_id,..}
            if url==&current.url && dispatcher_id==&current.dispatcher_id && device_id==&current.device_id),
            "The device pairing changed. Reopen the original Project."
        );
        Ok(())
    }

    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn binding(&self) -> &str {
        &self.binding
    }

    fn authorization(&self, digest: &str) -> Result<HeaderValue> {
        let via = match &self.authority {
            Authority::Device(via) => via.as_ref(),
            Authority::Worktree(proof) | Authority::Run(proof) => return Ok(proof.clone()),
        };
        let Via::Paired {
            dispatcher_id,
            device_id,
            key,
            ..
        } = via
        else {
            bail!("No paired Dispatcher.")
        };
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| anyhow::anyhow!("Unable to sign request."))?;
        let nonce = URL_SAFE_NO_PAD.encode(bytes);
        let time = now_ms();
        let device = device_id.as_str();
        let message = format!(
            "weave-project/1 {dispatcher_id} {device} {time} {nonce} POST {} {digest}",
            self.url
        );
        let signature = key
            .sign(&message)
            .map_err(|_| anyhow::anyhow!("Could not sign the request with this device."))?;
        Ok(HeaderValue::from_str(&format!(
            "WeaveProject {device}.{time}.{nonce}.{signature}"
        ))?)
    }

    pub async fn call(&self, mut request: Value) -> Result<Value> {
        if request["kind"] == "manifest"
            && self
                .direct
                .as_ref()
                .is_some_and(|s| s.empty_manifest(&request))
        {
            return Ok(json!({"files":[],"next":null}));
        }
        if request["kind"] == "part" && request.get("sourcePath").is_some() {
            ensure!(
                self.reuse,
                "Dispatcher does not support local content references."
            );
            request["kind"] = json!("reusePart");
        }
        let mut page = json!({"project": self.id});
        page["request"] = request;
        if let Some(snapshot) = self.tracker.snapshot() {
            page["progress"] = snapshot;
        }
        self.post(page)
            .await?
            .get_mut("value")
            .map(Value::take)
            .context("Invalid Project reply.")
    }

    async fn post(&self, value: Value) -> Result<Value> {
        let read = matches!(
            value["request"]["kind"].as_str(),
            Some("readPack" | "readFiles")
        );
        let (content_type, body) = wire::encode(value, self.binary.load(Ordering::Relaxed))?;
        self.send(content_type, body, read, None).await
    }

    async fn send(
        &self,
        content_type: &str,
        body: Vec<u8>,
        read: bool,
        ticket: Option<HeaderValue>,
    ) -> Result<Value> {
        ensure!(
            body.len() <= (6 << 20) + if ticket.is_some() { 4 } else { 0 },
            "This transfer page exceeds the limit."
        );
        let digest = matches!(self.authority, Authority::Device(_)).then(|| hash(&body));
        let mut auth = self.authorization(digest.as_deref().unwrap_or_default())?;
        auth.set_sensitive(true);
        self.tracker
            .sending(body.len(), content_type == wire::MIME || ticket.is_some());
        let mut post = self
            .client
            .post(self.url.clone())
            .header("authorization", auth)
            .header("content-type", content_type)
            .header("accept", wire::MIME)
            .header("accept-encoding", "identity");
        if let Some(ticket) = ticket {
            post = post.header("weave-upload", ticket);
        }
        if let Some(digest) = digest {
            post = post.header("x-weave-content", digest);
        }
        let mut response = post
            .body(body)
            .send()
            .await
            .context("The Dispatcher is unavailable.")?;
        match response.status().as_u16() {
            200 => (),
            403 if matches!(&self.authority, Authority::Run(_)) => bail!(
                "Worktree run denied or expired. Renew the identical weave_worktree_run request on the original trusted link, then resume --request {}.",
                self.binding
            ),
            403 if matches!(&self.authority, Authority::Worktree(_)) => bail!(
                "Worktree upload denied. Use weave_publish with the same request on the original trusted link, then retry."
            ),
            403 => bail!("File transfer denied. Check the device pairing and clock."),
            409 => bail!(
                "Working Tree conflict. Check the current revision before preparing another publication."
            ),
            400 => bail!("Project page rejected. Check for unsupported files or paths."),
            413 => bail!(
                "This upload exceeds the Project page limit. Keep the checkout and transfer state."
            ),
            404 => bail!("This Dispatcher does not support Project transfers."),
            _ => bail!(
                "Could not confirm the transfer. Keep the source and retry the same operation."
            ),
        }
        let binary = response
            .headers()
            .get("content-type")
            .is_some_and(|v| v == wire::MIME);
        ensure!(!binary || read, "Unexpected binary reply.");
        if response
            .headers()
            .get("weave-transfer")
            .is_some_and(|v| v == "binary-v1")
        {
            self.binary.store(true, Ordering::Relaxed);
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                data.len() + chunk.len() <= 6 << 20,
                "Unexpected transfer size."
            );
            data.extend_from_slice(&chunk);
        }
        self.tracker.received(data.len(), binary);
        if binary {
            wire::decode(&data)
        } else {
            Ok(serde_json::from_slice(&data)?)
        }
    }
}
