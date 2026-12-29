//! WebSocket fragmentation is handled below this layer. After WELCOME the
//! payload is a byte stream, including across message and UTF-8 boundaries.
use crate::Error;
use crate::Event;
use crate::Result;
use crate::Size;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use memchr::memmem::find;
use serde::Deserialize;

const MAX_SNAPSHOT: usize = 64 * 1024 * 1024;
const MAX_CONTROL: usize = 1024 * 1024;

pub(crate) fn hello(ticket: &str) -> Result<Vec<u8>> {
    let bytes = URL_SAFE_NO_PAD
        .decode(ticket)
        .or_else(|_| URL_SAFE.decode(ticket))
        .map_err(|_| Error::Protocol("invalid ticket"))?;
    if bytes.len() != 16 {
        return Err(Error::Protocol("invalid ticket"));
    }
    let mut result = vec![1];
    result.extend(bytes);
    Ok(result)
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Control {
    Resize {
        cols: u16,
        rows: u16,
        owner: Option<String>,
    },
    ChildExited {
        exit_code: i32,
    },
    #[serde(other)]
    Other,
}

pub struct Decoder {
    prefix: Vec<u8>,
    pending: Vec<u8>,
    record: usize,
    live: bool,
    searched: usize,
}

impl Decoder {
    pub fn welcome(frame: &[u8]) -> Result<Self> {
        if frame.first() == Some(&0x82) {
            return Err(Error::Protocol("data rejected"));
        }
        if frame.len() != 32 || frame[0] != 0x81 {
            return Err(Error::Protocol("data welcome"));
        }
        let nonce = u64::from_le_bytes(
            frame[24..]
                .try_into()
                .map_err(|_| Error::Protocol("nonce"))?,
        );
        if nonce == 0 {
            return Err(Error::Protocol("missing nonce"));
        }
        Ok(Self {
            prefix: format!("\x1b_rex1;{nonce};").into_bytes(),
            pending: vec![],
            record: 0,
            live: false,
            searched: 0,
        })
    }

    pub fn live(&self) -> bool {
        self.live
    }

    // Record header = tag, payload length, CRC. Leave CRCs and the record
    // contents to Ghostty. FINISH delimits the snapshot even without an APC.
    fn snapshot(&mut self) -> Result<Option<usize>> {
        if self.record == 0 {
            if self.pending.len() < 10 {
                return Ok(None);
            }
            if &self.pending[..10] != b"GHOSTSNP\x01\x00" {
                return Err(Error::Protocol("Ghostty envelope"));
            }
            self.record = 10;
        }
        loop {
            let Some(h) = self.pending.get(self.record..self.record + 10) else {
                return Ok(None);
            };
            let length = u32::from_le_bytes([h[2], h[3], h[4], h[5]]) as usize;
            let end = (self.record + 10)
                .checked_add(length)
                .filter(|n| *n <= MAX_SNAPSHOT)
                .ok_or(Error::Protocol("snapshot too large"))?;
            let finish = u16::from_le_bytes([h[0], h[1]]) == 6;
            if !finish && end > MAX_SNAPSHOT - 10 {
                return Err(Error::Protocol("missing FINISH"));
            }
            if self.pending.len() < end {
                return Ok(None);
            }
            self.record = end;
            if finish {
                return Ok(Some(end));
            }
        }
    }

    pub fn feed(&mut self, bytes: &[u8]) -> Result<Vec<Event>> {
        self.pending.extend_from_slice(bytes);
        let mut events = vec![];
        if !self.live {
            let Some(end) = self.snapshot()? else {
                return Ok(events);
            };
            let tail = self.pending.split_off(end);
            events.push(Event::Snapshot(std::mem::replace(&mut self.pending, tail)));
            self.live = true;
        }
        let mut rest = &self.pending[..];
        while !rest.is_empty() {
            let start = find(rest, &self.prefix);
            let n = start.unwrap_or_else(|| {
                let keep = (1..self.prefix.len().min(rest.len() + 1))
                    .rev()
                    .find(|&i| rest.ends_with(&self.prefix[..i]))
                    .unwrap_or(0);
                rest.len() - keep
            });
            if n > 0 {
                events.push(Event::Output(rest[..n].to_vec()));
                rest = &rest[n..];
            }
            if start.is_none() {
                break;
            }
            let body = &rest[self.prefix.len()..];
            let Some(offset) = find(&body[self.searched..], b"\x1b\\") else {
                if body.len() > MAX_CONTROL {
                    return Err(Error::Protocol("oversized APC"));
                }
                self.searched = body.len().saturating_sub(1);
                break;
            };
            let end = self.searched + offset;
            self.searched = 0;
            if end > MAX_CONTROL {
                return Err(Error::Protocol("oversized APC"));
            }
            match serde_json::from_slice(&body[..end])
                .map_err(|_| Error::Protocol("invalid APC"))?
            {
                Control::Resize { cols, rows, owner } => events.push(Event::Resize {
                    size: Size { cols, rows },
                    owner,
                }),
                Control::ChildExited { exit_code } => events.push(Event::Exit(exit_code)),
                Control::Other => {}
            }
            rest = &body[end + 2..];
        }
        self.pending.drain(..self.pending.len() - rest.len());
        Ok(events)
    }
}
