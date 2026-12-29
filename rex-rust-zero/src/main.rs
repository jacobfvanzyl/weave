//! Private demo pipe for the WVE-383 renderer. One process per selection.
//! No listener, credential fields, session mutations or terminal logs.
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use rex_rust_zero::Command;
use rex_rust_zero::Directory;
use rex_rust_zero::Error;
use rex_rust_zero::Event;
use rex_rust_zero::Host;
use rex_rust_zero::Result;
use rex_rust_zero::View;
use rex_rust_zero::discover;
use rex_rust_zero::inspect;
use rex_rust_zero::transport::Desktop;
use serde_json::Value;
use serde_json::json;
use tokio::io::AsyncBufReadExt;
use tokio::io::AsyncWriteExt;
use tokio::io::BufReader;
use tokio::sync::mpsc;

async fn emit(msg: Value) -> Result<()> {
    let mut line = msg.to_string();
    line.push('\n');
    let mut stdout = tokio::io::stdout();
    stdout
        .write_all(line.as_bytes())
        .await
        .map_err(|_| Error::Stopped)?;
    stdout.flush().await.map_err(|_| Error::Stopped)
}

fn directory(dir: &Directory, project: &str, opening: bool) -> Value {
    let sessions: Vec<_> = dir
        .sessions
        .iter()
        .filter_map(|s| {
            let label = s.label.strip_prefix("Weave · ")?;
            let (name, tab) = label.split_once(" / ").unwrap_or((label, label));
            (name == project).then(|| json!({"id":s.session_id,"label":tab}))
        })
        .collect();
    let projects = if sessions.is_empty() {
        json!([])
    } else {
        json!([{"name":project,"sessions":sessions}])
    };
    json!({"kind":"directory","opening":opening,"projects":projects})
}

fn layout(view: &View, hosts: &[Host], selected: &str) -> Value {
    let tabs: Vec<_> = view
        .windows
        .iter()
        .map(|w| {
            let blocks: Vec<_> = w
                .blocks()
                .map(|b| {
                    let host = match &b.host {
                        None => "Local",
                        Some(id) => hosts
                            .iter()
                            .find(|h| h.id.as_ref() == Some(id))
                            .map_or("Remote", |h| h.label.as_str()),
                    };
                    let label = if b.label.is_empty() {
                        &b.flavor
                    } else {
                        &b.label
                    };
                    json!({"id":b.block_id,"label":label,"host":host,"terminal":b.shell()})
                })
                .collect();
            json!({"id":w.window_id,"label":w.label,"blocks":blocks})
        })
        .collect();
    json!({"kind":"layout","session":view.session_id,"tabs":tabs,"selected":selected})
}

async fn input(tx: mpsc::Sender<Command>) -> Result<()> {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await.map_err(|_| Error::Stopped)? {
        let cmd = serde_json::from_str(&line).map_err(|_| Error::Protocol("demo command"))?;
        if tx.send(cmd).await.is_err() {
            // Let the driver report the actual socket/acknowledgement error.
            return std::future::pending().await;
        }
    }
    Ok(())
}

async fn output(mut events: mpsc::Receiver<Event>, client: String) -> Result<()> {
    while let Some(event) = events.recv().await {
        let update = match event {
            Event::Snapshot(bytes) => json!({"kind":"snapshot","data":STANDARD.encode(bytes)}),
            Event::Output(bytes) => json!({"kind":"output","data":STANDARD.encode(bytes)}),
            Event::Resize { size, owner } => {
                json!({"kind":"resize","size":{"cols":size.cols,"rows":size.rows},
                "mine":owner.as_ref()==Some(&client),"owned":owner.is_some()})
            }
            Event::Exit(code) => {
                json!({"kind":"offline","reason":format!("Shell exited ({code})")})
            }
        };
        emit(update).await?;
    }
    Ok(())
}

async fn demo() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let project = args.next().ok_or(Error::Unavailable)?;
    let route = Desktop::discover().await?;
    let Some(session) = args.next() else {
        return emit(directory(&discover(&route).await?, &project, false)).await;
    };
    let selection = inspect(&route, &session).await?;
    let dir = directory(&selection.directory, &project, true);
    if !dir["projects"][0]["sessions"]
        .as_array()
        .is_some_and(|ss| ss.iter().any(|s| s["id"] == session))
    {
        return Err(Error::Unavailable);
    }
    emit(dir).await?;
    let block = selection
        .view
        .select(args.next().as_deref())
        .ok_or(Error::Unavailable)?
        .block_id
        .clone();
    emit(layout(&selection.view, &selection.hosts, &block)).await?;
    let terminal = selection.attach(&block).await?;
    let client = terminal.client_id().to_owned();
    let (tx, rx) = mpsc::channel(64);
    let (send, events) = mpsc::channel(32);
    tokio::select! {
        result=input(tx)=>result,
        result=async{
            let (driver,renderer)=tokio::join!(terminal.run(rx,send),output(events,client));
            driver.and(renderer)
        }=>result,
    }
}

fn main() -> std::io::Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        if let Err(error) = demo().await {
            let _ = emit(json!({"kind":"offline","reason":error.to_string()})).await;
        }
    });
    // Tokio's stdin is a non-cancellable blocking read. Do not hold a failed
    // client open waiting for another keystroke to shut down the runtime.
    runtime.shutdown_background();
    Ok(())
}
