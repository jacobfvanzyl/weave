//! Read the person's inbox without attaching to threads or marking anything seen (WVE-278).

use std::process::ExitCode;

use clap::Args;
use clap::Subcommand;
use weave_host_protocol::dispatcher::INBOX_FEATURE;
use weave_host_protocol::dispatcher::InboxItem;
use weave_host_protocol::dispatcher::ListHostsRequest;
use weave_host_protocol::dispatcher::ListInboxRequest;
use weave_host_protocol::dispatcher::NotificationKind;
use weave_host_protocol::pending::QuestionKind;

use crate::clock::ago;
use crate::clock::now_ms;
use crate::dispatcher;

pub const LOG: &str = "warn";

#[derive(Args)]
pub struct InboxArgs {
    #[command(subcommand)]
    command: Option<InboxCommand>,
    /// Print the outstanding items as JSON.
    #[arg(long, global = true)]
    json: bool,
}

#[derive(Subcommand)]
enum InboxCommand {
    /// List requests, newest first (the default).
    List,
}

pub async fn command(args: InboxArgs) -> anyhow::Result<ExitCode> {
    let InboxCommand::List = args.command.unwrap_or(InboxCommand::List);
    let dispatcher = dispatcher::connect(&dispatcher::paths()?).await?;
    let done = async {
        dispatcher::require(&dispatcher, INBOX_FEATURE, "the inbox")?;
        let inbox = dispatcher.send(ListInboxRequest {}).await?;
        let items = inbox.items;
        let notices = inbox.notices;
        if args.json {
            let mut all = items
                .iter()
                .map(serde_json::to_value)
                .chain(notices.iter().map(serde_json::to_value))
                .collect::<Result<Vec<_>, _>>()?;
            all.sort_by_key(|entry| {
                std::cmp::Reverse(
                    entry["request"]["createdAt"]
                        .as_u64()
                        .or_else(|| entry["createdAt"].as_u64()),
                )
            });
            println!("{}", serde_json::to_string_pretty(&all)?);
        } else if items.is_empty() && notices.is_empty() {
            println!("No outstanding requests.");
        } else {
            let hosts = dispatcher.send(ListHostsRequest {}).await?.hosts;
            let now = now_ms();
            let mut rows = Vec::new();
            for item in &items {
                let name = hosts
                    .iter()
                    .find(|h| h.host_id == item.host_id)
                    .map_or(item.host_id.as_str(), |h| h.name.as_str());
                rows.push((item.request.created_at, describe(item, name, now)));
            }
            for notice in notices {
                let category = match notice.kind {
                    NotificationKind::Review => "review",
                    NotificationKind::Failure => "failed turn",
                    NotificationKind::Outage => "Host offline",
                    NotificationKind::Authentication => "expired authentication",
                    NotificationKind::Connector => "connector problem",
                    NotificationKind::Permission | NotificationKind::Question => "request",
                };
                let seen = if notice.seen_at.is_some() {
                    "seen"
                } else {
                    "unseen"
                };
                let host = hosts
                    .iter()
                    .find(|h| Some(&h.host_id) == notice.host_id.as_ref())
                    .map_or("", |h| h.name.as_str());
                let target = notice
                    .thread_id
                    .map(|id| id.to_string())
                    .or(notice.subject)
                    .unwrap_or_default();
                rows.push((
                    notice.created_at,
                    format!(
                        "{}  {category}  {seen}  {} ago  {host}  {target}",
                        notice.id,
                        ago(now, notice.created_at)
                    ),
                ));
            }
            rows.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
            for (_, row) in rows {
                println!("{row}");
            }
        }
        Ok(ExitCode::SUCCESS)
    }
    .await;
    dispatcher.shutdown().await;
    done
}

fn describe(item: &InboxItem, host: &str, now: u64) -> String {
    let kind = match item.request.kind {
        QuestionKind::Permission => "permission",
        QuestionKind::Elicitation => "question",
    };
    let seen = if item.seen_at.is_some() {
        "seen"
    } else {
        "unseen"
    };
    let status = if item.live { "" } else { " (last known)" };
    let age = ago(now, item.request.created_at);
    let deadline = item.request.expires_at.map_or_else(String::new, |end| {
        let zone = crate::clock::local_zone();
        format!(
            "  expires {}",
            crate::clock::describe(end, zone.as_deref().unwrap_or("UTC"))
        )
    });
    format!(
        "{}  {kind}  {seen}  {age} ago{deadline}  {host}{status}  {}",
        item.id, item.request.thread_id
    )
}

#[cfg(test)]
mod tests {
    use weave_host_protocol::pending::PendingSummary;

    use super::*;

    #[test]
    fn distinguishes_last_known_requests_from_live_ones() {
        let mut item = InboxItem {
            id: "i-1".to_owned(),
            alert_at: None,
            host_id: "h1".to_owned(),
            request: PendingSummary {
                thread_id: "t1".into(),
                pending_id: "p1".to_owned(),
                kind: QuestionKind::Permission,
                created_at: 1000,
                expires_at: None,
            },
            seen_at: None,
            live: false,
            resolved_at: None,
            resolution: None,
        };
        assert_eq!(
            describe(&item, "desk", 61000),
            "i-1  permission  unseen  1m ago  desk (last known)  t1"
        );
        item.live = true;
        item.seen_at = Some(2000);
        item.request.kind = QuestionKind::Elicitation;
        assert_eq!(
            describe(&item, "desk", 61000),
            "i-1  question  seen  1m ago  desk  t1"
        );
    }
}
