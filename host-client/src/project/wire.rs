//! One frame per independently recoverable transfer page. The header is a
//! length-prefixed UTF-8 envelope, followed by each distinct body once, in
//! first-use order. Compression never crosses a receipt boundary.
use std::collections::HashSet;
use std::io::Write as _;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use flate2::Compression;
use flate2::Decompress;
use flate2::FlushDecompress;
use flate2::Status;
use flate2::write::ZlibEncoder;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

use super::hash;

pub(super) const MIME: &str = "application/vnd.weave.page-v1";
const BLOCK: usize = 4 << 20;
const HEADER: usize = 1 << 20;
const SAMPLE: usize = 32 << 10;

fn deflate(data: &[u8]) -> Result<Vec<u8>> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(data)?;
    Ok(encoder.finish()?)
}

fn compress(data: Vec<u8>) -> Result<(&'static str, Vec<u8>)> {
    if data.len() < 1024
        || (data.len() > SAMPLE && deflate(&data[..SAMPLE])?.len() * 20 > SAMPLE * 19)
    {
        return Ok(("raw", data));
    }
    let packed = deflate(&data)?;
    if packed.len() < data.len() {
        Ok(("zlib", packed))
    } else {
        Ok(("raw", data))
    }
}

fn frame(page: Value, bytes: Vec<u8>) -> Result<Vec<u8>> {
    encode_frame(page, bytes, HEADER)
}

pub(super) fn upload(page: Value, bytes: Vec<u8>) -> Result<Vec<u8>> {
    ensure!(bytes.len() <= BLOCK, "Oversized upload frame.");
    encode_frame(page, bytes, 2 * HEADER)
}

fn encode_frame(page: Value, bytes: Vec<u8>, limit: usize) -> Result<Vec<u8>> {
    let (codec, data) = compress(bytes)?;
    let mut body = Vec::with_capacity(data.len() + 4096);
    body.extend_from_slice(&[0; 4]);
    serde_json::to_writer(&mut body, &json!({"codec":codec,"page":page}))?;
    let len = body.len() - 4;
    ensure!(len <= limit, "Transfer metadata exceeds the page limit.");
    body[..4].copy_from_slice(&(len as u32).to_be_bytes());
    body.extend_from_slice(&data);
    Ok(body)
}

// Old servers and native paired imports consume V1 put entries.
pub(super) fn legacy(request: &mut Value, mut bytes: &[u8]) -> Result<()> {
    let mut restore = |item: &mut Value| -> Result<()> {
        let obj = item.as_object_mut().context("Invalid legacy upload.")?;
        let size = obj
            .remove("size")
            .and_then(|v| v.as_u64())
            .filter(|n| *n <= bytes.len() as u64)
            .context("Invalid legacy slice.")? as usize;
        let (data, rest) = bytes.split_at(size);
        obj.remove("id");
        obj.insert("data".to_owned(), json!(STANDARD.encode(data)));
        bytes = rest;
        Ok(())
    };
    if request["kind"] == "part" {
        if request.get("sourcePath").is_none() {
            restore(request)?;
        }
    } else {
        for change in request["changes"]
            .as_array_mut()
            .context("Missing changes.")?
        {
            if change["kind"] == "put" {
                restore(change)?;
            }
        }
    }
    ensure!(bytes.is_empty(), "Unexpected legacy bytes.");
    Ok(())
}

pub(super) fn encode(mut page: Value, binary: bool) -> Result<(&'static str, Vec<u8>)> {
    if !binary {
        return Ok(("application/json", serde_json::to_vec(&page)?));
    }
    let mut seen = HashSet::new();
    let mut bytes = Vec::new();
    let mut total = 0;
    let mut add = |data: &mut Value| -> Result<()> {
        let raw = STANDARD.decode(data.as_str().context("Missing transfer data.")?)?;
        total += raw.len();
        ensure!(total <= BLOCK, "Oversized transfer.");
        let id = hash(&raw);
        if seen.insert(id.clone()) {
            bytes.extend_from_slice(&raw);
        }
        *data = json!({"id":id, "length":raw.len()});
        Ok(())
    };
    if let Some(req) = page.get_mut("request") {
        match req["kind"].as_str() {
            Some("part") if req.get("data").is_some() => add(&mut req["data"])?,
            Some("stage" | "pack") => {
                for change in req["changes"].as_array_mut().context("Missing changes.")? {
                    if change["kind"] == "put" {
                        add(&mut change["data"])?;
                    }
                }
            }
            _ => {}
        }
    }
    if seen.is_empty() {
        return Ok(("application/json", serde_json::to_vec(&page)?));
    }
    Ok((MIME, frame(page, bytes)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    codec: String,
    page: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Slice {
    id: String,
    length: usize,
}

fn unpack(data: &[u8]) -> Result<(Value, Vec<u8>)> {
    ensure!(data.len() >= 4, "Incomplete transfer.");
    let size = u32::from_be_bytes(data[..4].try_into()?) as usize;
    ensure!(
        size <= HEADER && data.len() >= size + 4,
        "Invalid transfer header."
    );
    let Header { codec, page } = serde_json::from_slice(&data[4..size + 4])?;
    let tail = &data[size + 4..];
    ensure!(tail.len() <= BLOCK, "Oversized transfer.");
    let bytes = if codec == "raw" {
        tail.to_vec()
    } else {
        ensure!(codec == "zlib", "Unknown transfer codec.");
        let mut d = Decompress::new(true);
        let mut dest = Vec::with_capacity(BLOCK + 1);
        let status = d.decompress_vec(tail, &mut dest, FlushDecompress::Finish)?;
        ensure!(
            status == Status::StreamEnd && d.total_in() == tail.len() as u64 && dest.len() <= BLOCK,
            "Invalid compressed page."
        );
        dest
    };
    Ok((page, bytes))
}

pub(super) fn decode(data: &[u8]) -> Result<Value> {
    let (mut page, bytes) = unpack(data)?;
    let blocks = page["value"]
        .as_array_mut()
        .filter(|b| (1..=512).contains(&b.len()))
        .context("Invalid transfer response.")?;
    let mut seen = std::collections::HashMap::<String, &[u8]>::new();
    let mut rest = &bytes[..];
    let mut total = 0;
    for block in blocks {
        let Slice { id, length } = serde_json::from_value(block["data"].take())?;
        ensure!(
            length <= BLOCK - total && id.len() == 64,
            "Invalid file range."
        );
        total += length;
        let raw = if let Some(prev) = seen.get(&id) {
            ensure!(prev.len() == length, "Inconsistent transfer range.");
            *prev
        } else {
            let (raw, next) = rest
                .split_at_checked(length)
                .context("Truncated transfer.")?;
            ensure!(hash(raw) == id, "File transfer failed verification.");
            rest = next;
            seen.insert(id, raw);
            raw
        };
        block["data"] = Value::String(STANDARD.encode(raw));
    }
    ensure!(rest.is_empty(), "Unexpected transfer bytes.");
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_and_control_messages_remain_json() -> Result<()> {
        for page in [
            json!({"kind":"open","project":null}),
            json!({"request":{"kind":"head"}}),
            json!({"request":{"kind":"stage","changes":[{"kind":"delete"}]}}),
        ] {
            let expected = serde_json::to_vec(&page)?;
            assert_eq!(encode(page, true)?, ("application/json", expected));
        }
        let old = json!({"request":{"kind":"part","data":"YWJj"}});
        assert_eq!(encode(old.clone(), false)?.1, serde_json::to_vec(&old)?);
        Ok(())
    }

    #[test]
    fn preserves_order_repeated_slices_zero_bytes_and_mode() -> Result<()> {
        let page = json!({"project":"p", "request":{"kind":"pack","index":2,"changes":[
            {"kind":"put","executable":true,"data":"YWJj"},
            {"kind":"put","data":""},{"kind":"delete"},
            {"kind":"put","data":"YWJj"},{"kind":"put","data":"AQI="}
        ]}});
        let (mime, encoded) = encode(page, true)?;
        assert_eq!(mime, MIME);
        let (meta, data) = unpack(&encoded)?;
        assert_eq!(data, b"abc\x01\x02");
        let mut blocks = meta["request"]["changes"].clone();
        assert_eq!(blocks[0]["executable"], true);
        assert_eq!(blocks[1]["data"]["id"], hash([]));
        blocks.as_array_mut().unwrap().remove(2);
        let response = decode(&frame(json!({"value":blocks}), data)?)?;
        assert_eq!(response["value"][2]["data"], "YWJj");
        assert_eq!(response["value"][3]["data"], "AQI=");
        Ok(())
    }

    #[test]
    fn rejects_malformed_or_oversized_and_trailing_data() -> Result<()> {
        let full = vec![17u8; BLOCK];
        let slice = json!({"data":{"length":BLOCK,"id":hash(&full)}});
        let page = json!({"value":[slice]});
        let mut payload = frame(page.clone(), full.clone())?;
        assert!(payload.len() < BLOCK / 4);
        assert!(decode(&payload).is_ok());
        assert!(decode(&payload[..payload.len() - 1]).is_err());
        payload.push(0);
        assert!(decode(&payload).is_err());
        assert!(decode(&frame(json!({"value":[slice,slice]}), full)?).is_err());
        assert!(decode(&frame(page, vec![17u8; BLOCK + 1])?).is_err());
        let wrong = json!({"value":[{"data":{"length":2,"id":hash([1,2])}}]});
        for data in [vec![1], vec![1, 3], vec![1, 2, 3]] {
            assert!(decode(&frame(wrong.clone(), data)?).is_err());
        }
        assert!(decode(&[255; 6]).is_err());
        assert!(decode(&[0; 3]).is_err());
        Ok(())
    }
}
