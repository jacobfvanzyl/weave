//! Observing is side-effect free. Never retry input on a broken connection.
use std::io::IsTerminal as _;
use std::io::Write as _;
use std::process::ExitCode;
use std::time::Duration;

use anyhow::bail;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use tokio::sync::mpsc;
use tokio::time::sleep;
use weave_thread_protocol::v2::ProcessMode as Mode;
use weave_thread_protocol::v2::ProcessState as State;

use super::Action;
use super::Info;
use super::Reply;
use super::key;
use super::safe;
use super::send;
use super::status;
use crate::commands::terminals::RawMode;
use crate::commands::terminals::filter::Filter;
use crate::commands::terminals::read_stdin;

fn ended(info: &Info) -> bool {
    matches!(
        info.state,
        State::Succeeded | State::Failed | State::Cancelled | State::Unknown | State::Conflict
    )
}

fn draw(filter: &mut Filter, bytes: &[u8]) -> anyhow::Result<()> {
    let mut stdout = std::io::stdout().lock();
    if stdout.is_terminal() {
        stdout.write_all(&filter.feed(bytes))?;
    } else {
        stdout.write_all(bytes)?;
    }
    stdout.flush()?;
    Ok(())
}

async fn type_bytes(info: &Info, data: &[u8]) -> anyhow::Result<Info> {
    let mut current = info.clone();
    let mut text = std::str::from_utf8(data)?;
    while !text.is_empty() {
        // Leave space for escaped control characters in the JSON envelope.
        let (part, rest) = text.split_at(text.floor_char_boundary(1800));
        current = status(Action::Input {
            id: current.id,
            key: key(),
            epoch: current.epoch,
            text: part.to_owned(),
        })
        .await?;
        text = rest;
    }
    Ok(current)
}

pub(in crate::commands) async fn follow(
    id: &str,
    mut cursor: u64,
    follow: bool,
    attach: bool,
    json: bool,
) -> anyhow::Result<ExitCode> {
    let interactive =
        attach && !json && std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    let mut filter = Filter::default();
    let mut restore = interactive;
    let mut raw = None;
    let (tx, mut typed) = mpsc::unbounded_channel::<Vec<u8>>();
    let mut input = Some(tx);
    let mut size = None;
    let mut warning = String::new();
    let mut reconnects = 0;
    let mut epoch = None;
    let mut partial = Vec::new();
    loop {
        let page = match send(Action::Logs {
            id: id.into(),
            cursor: Some(cursor),
            screen: Some(restore),
        })
        .await
        {
            Ok(reply) => reply,
            Err(error) if follow && reconnects < 3 => {
                reconnects += 1;
                eprintln!("Reconnecting at byte {cursor}. {error}\r");
                sleep(Duration::from_secs(reconnects)).await;
                restore = interactive;
                continue;
            }
            Err(error) => return Err(error),
        };
        let Reply::Logs {
            process,
            output,
            next,
            gap,
            screen,
        } = &page
        else {
            bail!("expected a command output page")
        };
        ensure!(
            process.id == id && *next >= cursor,
            "invalid command response"
        );
        if raw.is_some() && (reconnects > 0 || epoch != Some(process.epoch)) {
            // A handoff, including one on another device, is a boundary.
            // Never turn queued typing into a new takeover after a reconnect.
            let mut discarded = !partial.is_empty();
            partial.clear();
            while let Ok(bytes) = typed.try_recv() {
                if bytes.contains(&0x1d) {
                    return Ok(ExitCode::SUCCESS);
                }
                discarded = true;
            }
            if discarded {
                eprintln!("Input control or connection changed. Buffered typing discarded.\r");
            }
            size = None;
        }
        reconnects = 0;
        epoch = Some(process.epoch);
        if json {
            println!("{}", serde_json::to_string(&page)?);
        } else {
            if *gap && screen.is_none() {
                eprintln!("Output gap. Earlier bytes are unavailable.\r");
                filter = Filter::default();
            }
            if let Some(vt) = screen {
                filter = Filter::default();
                draw(&mut filter, b"\x1b[!p\x1b[H\x1b[2J")?;
                draw(&mut filter, vt.as_bytes())?;
            }
            for chunk in output {
                draw(&mut filter, &STANDARD.decode(&chunk.data)?)?;
            }
            if warning != process.detail {
                warning.clone_from(&process.detail);
                if !warning.is_empty() {
                    eprintln!("\r\n{}\r", safe(&warning));
                }
            }
        }
        let progressed = *next > cursor;
        cursor = *next;
        restore = false;
        let more = progressed && !output.is_empty();
        if more && (!interactive || ended(process)) {
            continue;
        }
        if !follow {
            return Ok(ExitCode::SUCCESS);
        }
        if ended(process) {
            return Ok(if process.state == State::Succeeded {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(
                    process
                        .exit_code
                        .and_then(|n| u8::try_from(n).ok())
                        .filter(|n| *n > 0)
                        .unwrap_or(1),
                )
            });
        }
        if interactive
            && process.state == State::Running
            && process.mode != Mode::Command
            && process.input != Some(false)
            && let Some(tx) = input.take()
        {
            raw = Some(RawMode::enable()?);
            eprintln!("Ctrl-] detaches. Typing takes control.\r");
            std::thread::spawn(move || read_stdin(tx));
        }
        let delay = if more {
            1
        } else if interactive {
            100
        } else {
            350
        };
        tokio::select! {
            _ = sleep(Duration::from_millis(delay)) => {},
            data = typed.recv(), if raw.is_some() => {
                let Some(bytes) = data else { return Ok(ExitCode::SUCCESS) };
                if bytes.contains(&0x1d) {
                    return Ok(ExitCode::SUCCESS);
                }
                partial.extend_from_slice(&bytes);
                let end = match std::str::from_utf8(&partial) {
                    Ok(_) => partial.len(),
                    Err(e) if e.error_len().is_none() => e.valid_up_to(),
                    Err(e) => return Err(e.into()),
                };
                if end == 0 {
                    continue;
                }
                let current = type_bytes(process, &partial[..end]).await?;
                partial.drain(..end);
                epoch = Some(current.epoch);
                // A passive attachment never changes the PTY for other clients.
                if current.mode == Mode::Terminal && current.controller.is_none()
                    && let Ok((columns, rows)) = crossterm::terminal::size()
                    && size != Some((columns, rows))
                {
                    status(Action::Resize {
                        id: id.into(),
                        key: key(),
                        epoch: current.epoch,
                        columns: u64::from(columns.clamp(1, 500)),
                        rows: u64::from(rows.clamp(1, 300)),
                    }).await?;
                    size = Some((columns, rows));
                }
            }
        }
    }
}
