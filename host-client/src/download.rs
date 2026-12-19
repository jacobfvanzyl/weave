//! Binary downloads for the paired Working Tree. The Dispatcher supplies
//! file metadata, never a URL to fetch or a credential to forward.
use std::io;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::Client;
use reqwest::Response;
use reqwest::StatusCode;
use reqwest::Url;
use reqwest::header::HeaderMap;
use reqwest::header::HeaderValue;
use reqwest::redirect::Policy;
use sha2::Digest as _;
use sha2::Sha256;

use crate::carry::Via;
use crate::paired::now_ms;
use crate::remote::DeviceKey;

pub const FEATURE: &str = "workingTreeDownloadV1";
const MAX_FILE: u64 = 256 << 20;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("This file requires a paired Dispatcher.")]
    Pairing,
    #[error("File access was refused. Check the pairing, device clock and file path.")]
    Refused,
    #[error("File or revision missing.")]
    Missing,
    #[error("The download was interrupted. Try again.")]
    Interrupted,
    #[error("The download did not match the requested file or revision.")]
    Invalid,
    #[error("Could not write the download: {0}")]
    Write(#[from] io::Error),
}

pub(crate) fn endpoint(paired: &str) -> Result<Url, Error> {
    let mut url = Url::parse(paired).map_err(|_| Error::Pairing)?;
    let scheme = match url.scheme() {
        "wss" => "https",
        "ws" if url.host_str() == Some("127.0.0.1") => "http",
        _ => return Err(Error::Pairing),
    };
    if url.path() != "/"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Error::Pairing);
    }
    url.set_scheme(scheme).map_err(|()| Error::Pairing)?;
    url.set_path("/tree/file");
    Ok(url)
}

pub fn valid_project(value: &str) -> bool {
    value.strip_prefix("p-").is_some_and(|id| {
        id.len() == 20
            && id
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    })
}

fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

struct Source<'a> {
    url: Url,
    dispatcher: &'a str,
    device: &'a str,
    key: &'a DeviceKey,
    path: String,
    project: Option<&'a str>,
}

impl Source<'_> {
    fn request(
        &self,
        client: &Client,
        revision: Option<&str>,
        id: Option<&str>,
        offset: u64,
    ) -> Result<reqwest::RequestBuilder, Error> {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| Error::Pairing)?;
        let nonce = URL_SAFE_NO_PAD.encode(bytes);
        let time = now_ms();
        let mut request = client
            .get(self.url.clone())
            .header("accept-encoding", "identity");
        let mut path = HeaderValue::from_str(&self.path).map_err(|_| Error::Invalid)?;
        path.set_sensitive(true);
        request = request.header("x-weave-path", path);
        if let Some(at) = revision {
            request = request.header("x-weave-revision", at);
        }
        let (range, etag) = if offset > 0 {
            let range = format!("bytes={offset}-");
            let etag = format!("\"{}\"", id.ok_or(Error::Invalid)?);
            request = request.header("range", &range).header("if-match", &etag);
            (range, etag)
        } else {
            ("-".into(), "-".into())
        };
        let device = self.device;
        let mut message = format!(
            "weave-file/1 {} {device} {time} {nonce} GET {} {} {} {range} {etag}",
            self.dispatcher,
            self.url,
            self.path,
            revision.unwrap_or("-")
        );
        if let Some(project) = self.project {
            request = request.header("x-weave-project", project);
            message.push(' ');
            message.push_str(project);
        }
        let signature = self.key.sign(&message).map_err(|_| Error::Pairing)?;
        let mut auth =
            HeaderValue::from_str(&format!("WeaveFile {device}.{time}.{nonce}.{signature}"))
                .map_err(|_| Error::Pairing)?;
        auth.set_sensitive(true);
        Ok(request.header("authorization", auth))
    }
}

#[derive(PartialEq, Eq)]
struct Pin {
    revision: String,
    id: String,
    size: u64,
}

fn exactly<'a>(headers: &'a HeaderMap, name: &str) -> Result<&'a str, Error> {
    let mut items = headers.get_all(name).iter();
    let value = items.next().ok_or(Error::Invalid)?;
    if items.next().is_some() {
        return Err(Error::Invalid);
    }
    value.to_str().map_err(|_| Error::Invalid)
}

fn check(
    response: &Response,
    path: &str,
    revision: Option<&str>,
    offset: u64,
) -> Result<Pin, Error> {
    match (response.status(), offset) {
        (StatusCode::OK, 0) | (StatusCode::PARTIAL_CONTENT, 1..) => {}
        (StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED, _) => return Err(Error::Refused),
        (StatusCode::NOT_FOUND, _) => return Err(Error::Missing),
        (StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE, _) => {
            return Err(Error::Interrupted);
        }
        _ => return Err(Error::Invalid),
    }
    let headers = response.headers();
    let at = exactly(headers, "x-weave-revision")?;
    let size = exactly(headers, "x-weave-size")?
        .parse::<u64>()
        .map_err(|_| Error::Invalid)?;
    let id = exactly(headers, "etag")?
        .strip_prefix('"')
        .and_then(|v| v.strip_suffix('"'))
        .ok_or(Error::Invalid)?;
    if !digest(at)
        || !digest(id)
        || revision.is_some_and(|r| r != at)
        || exactly(headers, "x-weave-path")? != path
        || size > MAX_FILE
        || exactly(headers, "content-type")? != "application/octet-stream"
        || headers.contains_key("content-encoding")
        || offset > size
        || (offset != 0 && offset == size)
        || (headers.contains_key("content-length")
            && exactly(headers, "content-length")? != (size - offset).to_string())
        || if offset == 0 {
            headers.contains_key("content-range")
        } else {
            exactly(headers, "content-range")? != format!("bytes {offset}-{}/{size}", size - 1)
        }
    {
        return Err(Error::Invalid);
    }
    Ok(Pin {
        revision: at.to_owned(),
        id: id.to_owned(),
        size,
    })
}

/// Stream a single file to a bounded sink. Only a lost transport is retried.
/// On error a prefix can have reached the sink. Publish a saved copy only
/// after this returns success and the final digest has been checked.
pub async fn download(
    via: &Via,
    project: Option<&str>,
    path: &str,
    revision: Option<&str>,
    expected_size: Option<u64>,
    mut accept: impl FnMut(&[u8], u64, u64) -> io::Result<()>,
) -> Result<(), Error> {
    let Via::Paired {
        url,
        dispatcher_id,
        device_id,
        key,
    } = via
    else {
        return Err(Error::Pairing);
    };
    if project.is_some_and(|id| !valid_project(id))
        || path.is_empty()
        || path.len() > 512
        || revision.is_some_and(|r| !digest(r))
    {
        return Err(Error::Invalid);
    }
    let source = Source {
        url: endpoint(url)?,
        project,
        dispatcher: dispatcher_id,
        device: device_id.as_str(),
        key,
        path: URL_SAFE_NO_PAD.encode(path),
    };
    let client = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .http2_adaptive_window(true)
        .build()
        .map_err(|_| Error::Interrupted)?;
    let mut hash = Sha256::new();
    let mut offset = 0;
    let mut pin: Option<Pin> = None;
    for attempt in 0..3 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(250 * attempt)).await;
        }
        let at = pin.as_ref().map(|v| v.revision.as_str()).or(revision);
        let id = pin.as_ref().map(|v| v.id.as_str());
        let Ok(mut response) = source.request(&client, at, id, offset)?.send().await else {
            continue;
        };
        let receipt = match check(&response, &source.path, at, offset) {
            Err(Error::Interrupted) => continue,
            result => result?,
        };
        if pin.as_ref().is_some_and(|known| *known != receipt)
            || expected_size.is_some_and(|n| n != receipt.size)
        {
            return Err(Error::Invalid);
        }
        let file = pin.get_or_insert(receipt);
        loop {
            match response.chunk().await {
                Ok(Some(bytes)) => {
                    if bytes.len() as u64 > file.size - offset {
                        return Err(Error::Invalid);
                    }
                    if bytes.is_empty() {
                        continue;
                    }
                    hash.update(&bytes);
                    offset += bytes.len() as u64;
                    accept(&bytes, offset, file.size)?;
                }
                Ok(None) if offset == file.size => {
                    if format!("{:x}", hash.finalize()) != file.id {
                        return Err(Error::Invalid);
                    }
                    return Ok(());
                }
                Err(_) if offset == file.size => return Err(Error::Interrupted),
                _ => break,
            }
        }
    }
    Err(Error::Interrupted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncBufReadExt as _;
    use tokio::io::AsyncWriteExt as _;
    use tokio::io::BufReader;
    use tokio::net::TcpListener;
    use tokio::time::timeout;

    #[test]
    fn only_the_paired_origin_can_receive_the_proof() {
        assert_eq!(
            endpoint("wss://example.org:8080").unwrap().as_str(),
            "https://example.org:8080/tree/file"
        );
        for bad in [
            "ws://example.org",
            "http://127.0.0.1",
            "wss://x@site",
            "wss://site/p",
            "wss://site?key=1",
            "wss://site/#pass",
        ] {
            assert!(endpoint(bad).is_err());
        }
    }

    async fn interrupted(bad: &str) -> (Result<(), Error>, Vec<u8>) {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let via = Via::Paired {
            url: format!("ws://{}", server.local_addr().unwrap()),
            dispatcher_id: "dispatcher-example".into(),
            device_id: "d-abcdefghijk1".into(),
            key: DeviceKey::generate(),
        };
        let revision = "a".repeat(64);
        let id = format!("{:x}", Sha256::digest(b"12345678"));
        let path = URL_SAFE_NO_PAD.encode("a file");
        let serve = async {
            let mut previous = String::new();
            for resume in [false, true] {
                let (socket, _) = server.accept().await.unwrap();
                let mut input = BufReader::new(socket);
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert_ne!(input.read_line(&mut headers).await.unwrap(), 0);
                }
                assert!(headers.starts_with("GET /tree/file HTTP/1.1\r\n"));
                assert!(headers.contains(&format!("x-weave-path: {path}\r\n")));
                let auth = headers
                    .lines()
                    .find(|s| s.starts_with("authorization: WeaveFile "))
                    .unwrap();
                assert_ne!(previous, auth);
                previous = auth.into();
                if resume {
                    assert!(headers.contains("range: bytes=3-\r\n"));
                    assert!(headers.contains(&format!("if-match: \"{id}\"\r\n")));
                    assert!(headers.contains(&format!("x-weave-revision: {revision}\r\n")));
                } else {
                    assert!(!headers.contains("range:"));
                    assert!(!headers.contains("x-weave-revision:"));
                }
                let mut response = format!(
                    "HTTP/1.1 {}\r\nConnection: close\r\nContent-Type: application/octet-stream\r\nX-Weave-Size: 8\r\nX-Weave-Revision: {revision}\r\nX-Weave-Path: {path}\r\nETag: \"{id}\"\r\n",
                    if resume {
                        "206 Partial Content"
                    } else {
                        "200 OK"
                    }
                );
                if resume {
                    response
                        .push_str("Content-Range: bytes 3-7/8\r\nContent-Length: 5\r\n\r\n45678");
                    response = match bad {
                        "range" => response.replace("bytes 3-", "bytes 2-"),
                        "status" => response.replace("206 Partial Content", "200 OK"),
                        "id" => response.replace(&id, &"b".repeat(64)),
                        "revision" => response.replace(&revision, &"b".repeat(64)),
                        "digest" => response.replace("45678", "45679"),
                        "redirect" => {
                            "HTTP/1.1 302 Found\r\nLocation: /moved\r\nContent-Length: 0\r\n\r\n"
                                .into()
                        }
                        _ => response,
                    };
                } else {
                    response.push_str("Content-Length: 8\r\n\r\n123");
                }
                input
                    .get_mut()
                    .write_all(response.as_bytes())
                    .await
                    .unwrap();
                input.get_mut().shutdown().await.unwrap();
            }
        };
        let mut out = Vec::new();
        let transfer = download(
            &via,
            None,
            "a file",
            None,
            Some(8),
            |bytes, position, total| {
                out.extend_from_slice(bytes);
                assert_eq!((position, total), (out.len() as u64, 8));
                Ok(())
            },
        );
        let ((), result) = timeout(Duration::from_secs(8), async {
            tokio::join!(serve, transfer)
        })
        .await
        .unwrap();
        (result, out)
    }

    #[tokio::test]
    async fn connection_drop_resumes_only_the_missing_bytes() {
        let (result, out) = interrupted("").await;
        result.unwrap();
        assert_eq!(out, b"12345678");
    }

    #[tokio::test]
    async fn never_splices_an_unverified_continuation() {
        for bad in ["range", "status", "id", "revision", "digest", "redirect"] {
            let (result, out) = interrupted(bad).await;
            assert!(matches!(result, Err(Error::Invalid)), "{bad}: {result:?}");
            if bad != "digest" {
                assert_eq!(out, b"123", "{bad}");
            }
        }
    }
}
