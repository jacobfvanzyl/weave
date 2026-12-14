//! A Thread borrows a configured operation on another Host. The target owns the receipt,
//! so reconnecting to either end never requires keeping a live tool call in the Dispatcher.

use agent_client_protocol::v1::schema::ToolKind;
use serde::Deserialize;
use serde_json::json;
use weave_host_protocol::operations::FEATURE;
use weave_host_protocol::operations::ListOperationsRequest;
use weave_host_protocol::operations::OperationAction;
use weave_host_protocol::operations::OperationRequest;
use weave_host_protocol::reports::why;
use weave_host_protocol::tools::Tool;
use weave_host_protocol::tools::ToolCallNotification;
use weave_host_protocol::turns::MAX_KEY;

use super::arguments;
use super::to_text;
use crate::Shared;
use crate::store::StoredHost;

const LIST: &str = "list_operations";
const START: &str = "start_operation";
const GET: &str = "get_operation";
const CANCEL: &str = "cancel_operation";
pub(super) const NAMES: &[&str] = &[LIST, START, GET, CANCEL];

pub(super) fn tools() -> Vec<Tool> {
    let tools = [
        (
            LIST,
            "List remote operations",
            "List the fixed operations another Host offers. Give its name or ID. Use the \
             returned hostId for all subsequent calls.",
        ),
        (
            START,
            "Start a remote operation",
            "Start a configured operation on another Host. Requires a thread policy approving \
             execute. Choose a fresh key. On a lost reply, repeat with the same Host ID, name \
             and key. Never repeat an unknown outcome with a new key.",
        ),
        (
            GET,
            "Check a remote operation",
            "Get this thread's operation state and bounded output by Host ID and key. \
             An unknown outcome needs investigation before retrying.",
        ),
        (
            CANCEL,
            "Cancel a remote operation",
            "Request cancellation of this thread's operation by Host ID and key. Check its \
             final state with get_operation. Cancellation cannot undo effects.",
        ),
    ];
    tools
        .into_iter()
        .map(|(name, title, description)| {
            let mut properties = json!({"host": {"type": "string", "minLength": 1}});
            let mut required = vec!["host"];
            if name != LIST {
                properties["key"] = json!({"type": "string", "minLength": 1, "maxLength": MAX_KEY});
                required.push("key");
            }
            if name == START {
                properties["name"] = json!({"type": "string", "minLength": 1});
                required.push("name");
            }
            Tool {
                name: name.to_owned(),
                title: title.to_owned(),
                description: description.to_owned(),
                input_schema: json!({
                    "type": "object",
                    "properties": properties,
                    "required": required,
                    "additionalProperties": false
                }),
            }
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    host: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    host: String,
    key: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    host: String,
    key: String,
}

pub(super) async fn respond(
    shared: &Shared,
    calling: &StoredHost,
    call: &ToolCallNotification,
) -> Result<String, String> {
    let tool = call.tool.as_str();
    let (host, operation) = match tool {
        LIST => (arguments::<Target>(tool, &call.arguments)?.host, None),
        START => {
            let Start { host, key, name } = arguments(tool, &call.arguments)?;
            if !call.caller.policy.approve.contains(&ToolKind::Execute) {
                return Err("This Thread's permission policy must approve execute to start a remote operation.".into());
            }
            (host, Some((key, OperationAction::Start { name })))
        }
        GET | CANCEL => {
            let Lookup { host, key } = arguments(tool, &call.arguments)?;
            (
                host,
                Some((
                    key,
                    if tool == GET {
                        OperationAction::Get
                    } else {
                        OperationAction::Cancel
                    },
                )),
            )
        }
        _ => return Err("Unknown operation tool.".into()),
    };
    let thread_id = &call.caller.thread_id;
    if !call.may_reach_hosts
        || shared
            .thread(&calling.host_id, thread_id)
            .is_some_and(|thread| thread.started_by_host.is_some())
    {
        return Err(
            "Remote operations require a current calling Host and reach only one hop.".into(),
        );
    }
    let target = shared.resolve_host(&host).map_err(|e| why(&e))?;
    if target.host_id == calling.host_id {
        return Err("Choose another Host.".into());
    }
    if operation.is_some() && host != target.host_id {
        return Err("Use the stable hostId returned by list_operations.".into());
    }
    let handle = shared
        .handle(&target.host_id)
        .ok_or("The target Host is offline. Try the same request when it reconnects.")?;
    if !handle.hello().features.iter().any(|f| f == FEATURE) {
        return Err("The target Host does not support remote operations.".into());
    }
    let Some((key, action)) = operation else {
        let offered = handle
            .send(ListOperationsRequest {})
            .await
            .map_err(|e| why(&e))?;
        return to_text(&json!({"hostId":target.host_id,"operations":offered.operations}));
    };
    let response = handle
        .send(OperationRequest {
            origin_host: calling.host_id.clone(),
            thread_id: thread_id.clone(),
            key,
            action,
        })
        .await
        .map_err(|e| {
            format!(
                "{} Check the same Host and key before trying again.",
                why(&e)
            )
        })?;
    to_text(&response)
}
