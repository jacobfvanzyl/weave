//! A stream's input for its window ([`INPUT_FEATURE`]): the client's pointer, scroll, key, text
//! and focus messages, checked and turned into the helper's stdin lines (`screen/AGENTS.md`,
//! "Input"), which post them to the window's app. The Host keeps nothing of them; the helper
//! answers with an `input` event when input can't reach the window, which the streams are sent.
//!
//! [`INPUT_FEATURE`]: weave_host_protocol::screens::INPUT_FEATURE

use serde_json::Value;
use serde_json::json;
use weave_host_protocol::screens::stream::ClientMessage;
use weave_host_protocol::screens::stream::KeyAction;
use weave_host_protocol::screens::stream::MAX_TEXT;
use weave_host_protocol::screens::stream::Modifier;
use weave_host_protocol::screens::stream::PointerAction;
use weave_host_protocol::screens::stream::PointerButton;
use weave_host_protocol::screens::stream::ScrollPhase;

/// The furthest a scroll may go either way, in pictures.
const MAX_SCROLL: f64 = 10.0;
/// The most clicks one press counts.
const MAX_CLICKS: u32 = 3;
/// The longest key code the helper knows (`AudioVolumeDown`, say), with room.
const MAX_CODE: usize = 32;

/// The helper's line for an input message; none for a message that isn't input or doesn't hold
/// together (a position that isn't a number, text too long), which is dropped.
pub(crate) fn line(message: &ClientMessage) -> Option<Value> {
    match message {
        ClientMessage::Resize { .. }
        | ClientMessage::Keyframe {}
        | ClientMessage::Applications(_)
        | ClientMessage::OpenApplication(_)
        | ClientMessage::Bring { .. }
        | ClientMessage::ReturnWindow { .. }
        | ClientMessage::Tile {}
        | ClientMessage::Cascade {}
        | ClientMessage::Restore {} => None,
        ClientMessage::Pointer(pointer) => {
            let mut line = json!({
                "type": "pointer",
                "action": match pointer.action {
                    PointerAction::Down => "down",
                    PointerAction::Up => "up",
                    PointerAction::Move => "move",
                },
                "x": position(pointer.x)?,
                "y": position(pointer.y)?,
                "button": match pointer.button {
                    PointerButton::Left => "left",
                    PointerButton::Right => "right",
                    PointerButton::Middle => "middle",
                },
                "modifiers": modifiers(&pointer.modifiers),
            });
            if let Some(clicks) = pointer.clicks {
                line["clicks"] = json!(clicks.clamp(1, MAX_CLICKS));
            }
            Some(line)
        }
        ClientMessage::Scroll(scroll) => {
            let dx = distance(scroll.dx)?;
            let dy = distance(scroll.dy)?;
            if dx == 0.0 && dy == 0.0 && scroll.phase.is_none() {
                return None;
            }
            let mut line = json!({
                "type": "scroll",
                "x": position(scroll.x)?,
                "y": position(scroll.y)?,
                "dx": dx,
                "dy": dy,
                "modifiers": modifiers(&scroll.modifiers),
            });
            if let Some(phase) = scroll.phase {
                line["phase"] = json!(match phase {
                    ScrollPhase::Began => "began",
                    ScrollPhase::Changed => "changed",
                    ScrollPhase::Ended => "ended",
                });
            }
            Some(line)
        }
        ClientMessage::Key(key) => {
            if key.code.is_empty() || key.code.len() > MAX_CODE {
                return None;
            }
            Some(json!({
                "type": "key",
                "action": match key.action {
                    KeyAction::Down => "down",
                    KeyAction::Up => "up",
                    KeyAction::Press => "press",
                },
                "code": key.code,
                "repeat": key.repeat,
                "modifiers": modifiers(&key.modifiers),
            }))
        }
        ClientMessage::Text { text } => {
            let count = text.chars().count();
            (count > 0 && count <= MAX_TEXT).then(|| json!({"type": "text", "text": text}))
        }
        ClientMessage::Focus { focused } => Some(json!({"type": "focus", "focused": focused})),
    }
}

/// A position on the picture: a number, a little outside it the edge (a drag past the Block's
/// edge), far outside none.
fn position(value: f64) -> Option<f64> {
    (value.is_finite() && (-1.0..=2.0).contains(&value)).then(|| value.clamp(0.0, 1.0))
}

fn distance(value: f64) -> Option<f64> {
    (value.is_finite() && value.abs() <= MAX_SCROLL).then_some(value)
}

fn modifiers(modifiers: &[Modifier]) -> Vec<&'static str> {
    modifiers
        .iter()
        .map(|modifier| match modifier {
            Modifier::Shift => "shift",
            Modifier::Control => "control",
            Modifier::Option => "option",
            Modifier::Command => "command",
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;
    use serde_json::json;
    use weave_host_protocol::screens::stream::ClientMessage;

    use super::line;

    fn parsed(text: &str) -> ClientMessage {
        serde_json::from_str(text).expect("a client message")
    }

    #[test]
    fn pointers_become_the_helpers_lines() {
        assert_eq!(
            line(&parsed(
                r#"{"pointer":{"action":"down","x":0.25,"y":0.5,"clicks":2}}"#
            )),
            Some(json!({
                "type": "pointer", "action": "down", "x": 0.25, "y": 0.5, "button": "left",
                "clicks": 2, "modifiers": [],
            }))
        );
        assert_eq!(
            line(&parsed(
                r#"{"pointer":{"action":"move","x":1.5,"y":-0.2,"button":"right","modifiers":["shift"]}}"#
            )),
            Some(json!({
                "type": "pointer", "action": "move", "x": 1.0, "y": 0.0, "button": "right",
                "modifiers": ["shift"],
            }))
        );
        assert_eq!(
            line(&parsed(
                r#"{"pointer":{"action":"up","x":0.5,"y":0.5,"clicks":40}}"#
            ))
            .map(|line| line["clicks"].clone()),
            Some(json!(3))
        );
        assert_eq!(
            line(&parsed(r#"{"pointer":{"action":"up","x":7,"y":0.5}}"#)),
            None
        );
    }

    #[test]
    fn scrolls_keys_text_and_focus() {
        assert_eq!(
            line(&parsed(
                r#"{"scroll":{"x":0.5,"y":0.5,"dy":0.1,"phase":"began"}}"#
            )),
            Some(json!({
                "type": "scroll", "x": 0.5, "y": 0.5, "dx": 0.0, "dy": 0.1, "phase": "began",
                "modifiers": [],
            }))
        );
        assert_eq!(
            line(&parsed(r#"{"scroll":{"x":0.5,"y":0.5}}"#)),
            None,
            "a scroll that goes nowhere"
        );
        assert_eq!(
            line(&parsed(r#"{"scroll":{"x":0.5,"y":0.5,"dy":11}}"#)),
            None
        );
        assert_eq!(
            line(&parsed(
                r#"{"key":{"action":"press","code":"KeyC","modifiers":["command"]}}"#
            )),
            Some(json!({
                "type": "key", "action": "press", "code": "KeyC", "repeat": false,
                "modifiers": ["command"],
            }))
        );
        assert_eq!(
            line(&parsed(r#"{"key":{"action":"press","code":""}}"#)),
            None
        );
        assert_eq!(
            line(&parsed(r#"{"text":{"text":"héllo\n"}}"#)),
            Some(json!({"type": "text", "text": "héllo\n"}))
        );
        assert_eq!(line(&parsed(r#"{"text":{"text":""}}"#)), None);
        let long = "a".repeat(super::MAX_TEXT + 1);
        assert_eq!(line(&ClientMessage::Text { text: long }), None);
        assert_eq!(
            line(&parsed(r#"{"focus":{"focused":false}}"#)),
            Some(json!({"type": "focus", "focused": false}))
        );
        assert_eq!(line(&parsed(r#"{"keyframe":{}}"#)), None);
    }
}
