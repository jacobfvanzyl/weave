//! Writes finished history above the viewport, into the terminal's own scrollback.
//!
//! Adapted from openai/codex `codex-rs/tui/src/insert_history.rs` (Apache-2.0). History is
//! inserted with escape sequences rather than a ratatui render: a scroll region limited to the
//! rows above the viewport lets new lines push older ones into native scrollback while the
//! viewport stays put. A row's web links are written as hyperlinks (OSC 8) around their columns,
//! after its text has been filtered.

use std::fmt;
use std::io;
use std::io::Write;

use crossterm::Command;
use crossterm::cursor::MoveTo;
use crossterm::queue;
use crossterm::style::Attribute;
use crossterm::style::Print;
use crossterm::style::SetAttribute;
use crossterm::style::SetBackgroundColor;
use crossterm::style::SetForegroundColor;
use crossterm::terminal::Clear;
use crossterm::terminal::ClearType;
use ratatui::backend::Backend;
use ratatui::backend::IntoCrossterm;
use ratatui::layout::Rect;
use ratatui::layout::Size;
use ratatui::style::Modifier;
use ratatui::style::Style;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

use crate::custom_terminal::Terminal;
use crate::links;
use crate::links::RowLink;
use crate::wrapping::DisplayLine;

/// Insert `lines` above the viewport. Lines must already fit the viewport width.
pub fn insert_history_lines<B>(terminal: &mut Terminal<B>, lines: &[DisplayLine]) -> io::Result<()>
where
    B: Backend<Error = io::Error> + Write,
{
    if lines.is_empty() {
        return Ok(());
    }
    let screen = terminal.size()?;
    let mut area = terminal.viewport_area;
    let restore = terminal.last_known_cursor_pos;
    let writer = terminal.backend_mut();
    let mut remaining = lines;

    // While the viewport is not yet at the bottom of the screen, move it down instead of
    // scrolling anything into scrollback, and write the first lines into the freed rows.
    if area.bottom() < screen.height {
        let room = usize::from(screen.height - area.bottom()).min(lines.len());
        let room_rows = u16::try_from(room).unwrap_or(u16::MAX);
        queue!(
            writer,
            SetScrollRegion(area.top() + 1..screen.height),
            MoveTo(0, area.top())
        )?;
        for _ in 0..room_rows {
            // Reverse index at the top margin scrolls the region down by one row.
            queue!(writer, Print("\x1bM"))?;
        }
        queue!(writer, ResetScrollRegion)?;
        for (row, line) in (area.top()..).zip(&lines[..room]) {
            queue!(writer, MoveTo(0, row))?;
            write_line(writer, line)?;
        }
        area.y += room_rows;
        remaining = &lines[room..];
    }

    // ┌─Screen───────────────────────┐
    // │┌╌Scroll region╌╌╌╌╌╌╌╌╌╌╌╌╌╌┐│  With the viewport at the bottom, the rest are
    // │┆                            ┆│  written at the bottom of a region above it, so
    // │█╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┘│  older rows scroll off the top into scrollback.
    // │╭─Viewport───────────────────╮│
    // │╰────────────────────────────╯│
    // └──────────────────────────────┘
    if !remaining.is_empty() {
        // A region needs at least two rows; callers keep that much room above the viewport.
        if area.top() >= 2 {
            queue!(
                writer,
                SetScrollRegion(1..area.top()),
                MoveTo(0, area.top() - 1)
            )?;
            for line in remaining {
                queue!(writer, Print("\r\n"))?;
                write_line(writer, line)?;
            }
            queue!(writer, ResetScrollRegion)?;
        } else if let Some(line) = remaining.last() {
            queue!(writer, MoveTo(0, 0))?;
            write_line(writer, line)?;
        }
    }
    queue!(writer, MoveTo(restore.x, restore.y))?;

    if area != terminal.viewport_area {
        terminal.set_viewport_area(area);
    }
    Ok(())
}

/// Repaint a screen that history has filled, after the terminal resized it to `screen`: the
/// newest of `tail`, the rows written last and wrapped to the screen's width, over the screen
/// from the top, and the viewport `height` rows at the bottom, which it returns. Terminals move
/// content differently when they resize, pulling rows back from scrollback or not, so neither
/// the viewport's old place nor what's on screen can be trusted, and scrollback can't be
/// touched (WVE-261).
pub fn repaint_tail<B>(
    terminal: &mut Terminal<B>,
    screen: Size,
    height: u16,
    tail: &[DisplayLine],
) -> io::Result<Rect>
where
    B: Backend<Error = io::Error> + Write,
{
    let height = height.clamp(1, screen.height.max(1));
    let top = screen.height - height;
    let shown = &tail[tail.len().saturating_sub(usize::from(top))..];
    let first = top - u16::try_from(shown.len()).unwrap_or(top);
    let restore = terminal.last_known_cursor_pos;
    let writer = terminal.backend_mut();
    for (row, line) in (first..).zip(shown) {
        queue!(writer, MoveTo(0, row))?;
        write_line(writer, line)?;
    }
    queue!(writer, MoveTo(restore.x, restore.y))?;
    let area = Rect::new(0, top, screen.width, height);
    terminal.reset_viewport_at(area)?;
    Ok(area)
}

/// Scroll the rows above the viewport up by `rows`, pushing the oldest into scrollback, so the
/// viewport can grow upward into the freed space.
pub fn make_room_above<B>(
    terminal: &mut Terminal<B>,
    viewport_top: u16,
    rows: u16,
) -> io::Result<()>
where
    B: Backend<Error = io::Error> + Write,
{
    if rows == 0 || viewport_top < 2 {
        return Ok(());
    }
    let restore = terminal.last_known_cursor_pos;
    let writer = terminal.backend_mut();
    queue!(
        writer,
        SetScrollRegion(1..viewport_top),
        MoveTo(0, viewport_top - 1)
    )?;
    for _ in 0..rows {
        queue!(writer, Print("\r\n"))?;
    }
    queue!(writer, ResetScrollRegion, MoveTo(restore.x, restore.y))?;
    Ok(())
}

/// OSC 133 `A`: a prompt starts on this row, which a terminal's prompt jumps go to.
const PROMPT_MARK: &str = "\x1b]133;A\x1b\\";

fn write_line<W: Write>(writer: &mut W, row: &DisplayLine) -> io::Result<()> {
    if row.prompt {
        queue!(writer, Print(PROMPT_MARK))?;
    }
    queue!(writer, SetAttribute(Attribute::Reset))?;
    // A row with a background, a sent prompt's or a run's, clears in it, so it fills the row
    // to the screen's edge as the fullscreen transcript fills it (WVE-261).
    if let Some(background) = row.line.style.bg {
        queue!(writer, SetBackgroundColor(background.into_crossterm()))?;
    }
    queue!(
        writer,
        Clear(ClearType::UntilNewLine),
        SetAttribute(Attribute::Reset)
    )?;
    let line = &row.line;
    let mut column = 0u16;
    let mut open: Option<&RowLink> = None;
    for span in &line.spans {
        apply_style(writer, line.style.patch(span.style))?;
        // History bypasses ratatui's buffer, so filter control characters here: agent output
        // is untrusted and must not be able to emit escape sequences. Links, whose
        // destinations are already safe, are the only ones written.
        let text: String = span.content.chars().filter(|c| !c.is_control()).collect();
        let mut run = String::new();
        for grapheme in text.graphemes(true) {
            let link = row.links.iter().find(|link| link.columns.contains(&column));
            if link != open {
                queue!(writer, Print(std::mem::take(&mut run)))?;
                if open.is_some() {
                    queue!(writer, Print(links::CLOSE))?;
                }
                if let Some(link) = link {
                    queue!(writer, Print(links::open(&link.destination)))?;
                }
                open = link;
            }
            run.push_str(grapheme);
            column = column.saturating_add(u16::try_from(grapheme.width()).unwrap_or(u16::MAX));
        }
        queue!(writer, Print(run), SetAttribute(Attribute::Reset))?;
    }
    if open.is_some() {
        queue!(writer, Print(links::CLOSE))?;
    }
    Ok(())
}

fn apply_style<W: Write>(writer: &mut W, style: Style) -> io::Result<()> {
    if let Some(fg) = style.fg {
        queue!(writer, SetForegroundColor(fg.into_crossterm()))?;
    }
    if let Some(bg) = style.bg {
        queue!(writer, SetBackgroundColor(bg.into_crossterm()))?;
    }
    let modifiers = style.add_modifier - style.sub_modifier;
    for (modifier, attribute) in [
        (Modifier::BOLD, Attribute::Bold),
        (Modifier::DIM, Attribute::Dim),
        (Modifier::ITALIC, Attribute::Italic),
        (Modifier::UNDERLINED, Attribute::Underlined),
        (Modifier::REVERSED, Attribute::Reverse),
        (Modifier::CROSSED_OUT, Attribute::CrossedOut),
    ] {
        if modifiers.contains(modifier) {
            queue!(writer, SetAttribute(attribute))?;
        }
    }
    Ok(())
}

/// DECSTBM: limit scrolling to rows `start..=end` (1-based, inclusive).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetScrollRegion(pub std::ops::Range<u16>);

impl Command for SetScrollRegion {
    fn write_ansi(&self, f: &mut impl fmt::Write) -> fmt::Result {
        write!(f, "\x1b[{};{}r", self.0.start, self.0.end)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResetScrollRegion;

impl Command for ResetScrollRegion {
    fn write_ansi(&self, f: &mut impl fmt::Write) -> fmt::Result {
        write!(f, "\x1b[r")
    }
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;
    use ratatui::layout::Position;
    use ratatui::style::Color;
    use ratatui::text::Line;
    use ratatui::text::Span;

    use super::*;
    use crate::test_backend::VT100Backend;

    fn rows(terminal: &Terminal<VT100Backend>) -> Vec<String> {
        terminal
            .backend()
            .vt100()
            .screen()
            .rows(0, 40)
            .map(|row| row.trim_end().to_owned())
            .collect()
    }

    fn draw_viewport(terminal: &mut Terminal<VT100Backend>, text: &str) {
        terminal
            .draw(|frame| {
                let area = frame.area();
                frame
                    .buffer_mut()
                    .set_string(area.x, area.y, text, Style::default());
            })
            .expect("draw");
    }

    #[test]
    fn a_resized_screen_is_repainted_from_the_newest_rows_with_the_viewport_at_the_bottom() {
        let mut terminal = Terminal::with_cursor_position(
            VT100Backend::with_scrollback(20, 6, 10),
            Position::ORIGIN,
        );
        // What a terminal left after moving things around: a stale live row among history.
        terminal.set_viewport_area(Rect::new(0, 1, 20, 2));
        draw_viewport(&mut terminal, "Working");
        let tail: Vec<DisplayLine> = (0..10)
            .map(|row| Line::from(format!("r{row}")).into())
            .collect();

        let area = repaint_tail(&mut terminal, Size::new(20, 6), 2, &tail).expect("repaint");
        draw_viewport(&mut terminal, "live");

        assert_eq!(area, Rect::new(0, 4, 20, 2));
        assert_eq!(rows(&terminal), ["r6", "r7", "r8", "r9", "live", ""]);
    }

    #[test]
    fn history_pushes_viewport_down_until_it_reaches_the_bottom() {
        let mut terminal =
            Terminal::with_cursor_position(VT100Backend::new(20, 6), Position::ORIGIN);
        terminal.set_viewport_area(Rect::new(0, 0, 20, 2));
        draw_viewport(&mut terminal, "viewport");

        insert_history_lines(
            &mut terminal,
            &[Line::from("one").into(), Line::from("two").into()],
        )
        .expect("insert");
        draw_viewport(&mut terminal, "viewport");

        assert_eq!(terminal.viewport_area, Rect::new(0, 2, 20, 2));
        assert_eq!(rows(&terminal), ["one", "two", "viewport", "", "", ""]);
    }

    #[test]
    fn history_scrolls_older_lines_off_once_the_viewport_is_at_the_bottom() {
        let mut terminal = Terminal::with_cursor_position(
            VT100Backend::with_scrollback(20, 4, 10),
            Position::ORIGIN,
        );
        terminal.set_viewport_area(Rect::new(0, 2, 20, 2));
        draw_viewport(&mut terminal, "viewport");

        let lines: Vec<DisplayLine> = ["a", "b", "c"]
            .into_iter()
            .map(|text| Line::from(text).into())
            .collect();
        insert_history_lines(&mut terminal, &lines).expect("insert");

        assert_eq!(terminal.viewport_area, Rect::new(0, 2, 20, 2));
        assert_eq!(rows(&terminal), ["b", "c", "viewport", ""]);
    }

    #[test]
    fn a_single_line_above_a_top_anchored_viewport_lands_in_row_zero() {
        let mut terminal =
            Terminal::with_cursor_position(VT100Backend::new(20, 6), Position::ORIGIN);
        terminal.set_viewport_area(Rect::new(0, 0, 20, 2));
        draw_viewport(&mut terminal, "viewport");

        insert_history_lines(&mut terminal, &[Line::from("first").into()]).expect("insert");
        draw_viewport(&mut terminal, "viewport");

        assert_eq!(rows(&terminal), ["first", "viewport", "", "", "", ""]);
    }

    #[test]
    fn overflow_beyond_the_free_rows_scrolls_into_scrollback() {
        let mut terminal = Terminal::with_cursor_position(
            VT100Backend::with_scrollback(20, 5, 10),
            Position::ORIGIN,
        );
        terminal.set_viewport_area(Rect::new(0, 0, 20, 2));
        draw_viewport(&mut terminal, "viewport");

        let lines: Vec<DisplayLine> = ["a", "b", "c", "d", "e"]
            .into_iter()
            .map(|text| Line::from(text).into())
            .collect();
        insert_history_lines(&mut terminal, &lines).expect("insert");

        assert_eq!(terminal.viewport_area, Rect::new(0, 3, 20, 2));
        assert_eq!(rows(&terminal), ["c", "d", "e", "viewport", ""]);
    }

    /// A sent prompt's block and a run's row are filled to the screen's edge, as the
    /// fullscreen transcript fills them, not just behind their text (WVE-261).
    #[test]
    fn a_row_with_a_background_is_filled_across_the_screen() {
        let mut terminal =
            Terminal::with_cursor_position(VT100Backend::new(20, 4), Position::ORIGIN);
        terminal.set_viewport_area(Rect::new(0, 0, 20, 1));
        let fill = Color::Blue;
        let mut row: DisplayLine = Line::from("› hi").into();
        row.line.style = Style::default().bg(fill);
        let plain: DisplayLine = Line::from("plain").into();

        insert_history_lines(&mut terminal, &[row, plain]).expect("insert");

        let screen = terminal.backend().vt100().screen();
        let background = |row, column| screen.cell(row, column).map(vt100::Cell::bgcolor);
        assert_eq!(background(0, 2), Some(vt100::Color::Idx(4)));
        assert_eq!(background(0, 19), Some(vt100::Color::Idx(4)));
        assert_eq!(background(1, 19), Some(vt100::Color::Default));
    }

    #[test]
    fn control_characters_never_reach_the_terminal() {
        let mut terminal =
            Terminal::with_cursor_position(VT100Backend::new(20, 4), Position::ORIGIN);
        terminal.set_viewport_area(Rect::new(0, 0, 20, 1));

        insert_history_lines(&mut terminal, &[Line::from("ok\x1b[2Jstill").into()])
            .expect("insert");

        assert_eq!(rows(&terminal)[0], "ok[2Jstill");
    }

    #[test]
    fn links_are_written_around_their_columns_after_filtering() {
        let row = DisplayLine {
            line: Line::from(vec![
                Span::raw("see "),
                Span::styled("the\x1b]8;; docs", Style::default().fg(Color::Cyan)),
                Span::raw(" now"),
            ]),
            source: None,
            links: vec![RowLink {
                columns: 4..16,
                destination: "https://doc.rust-lang.org".into(),
            }],
            prompt: false,
        };
        let mut written = Vec::new();
        write_line(&mut written, &row).expect("write");
        let written = String::from_utf8(written).expect("utf-8");
        assert!(!written.contains(PROMPT_MARK));
        let mut marked = Vec::new();
        write_line(
            &mut marked,
            &DisplayLine {
                prompt: true,
                ..row.clone()
            },
        )
        .expect("write");
        assert!(
            String::from_utf8(marked)
                .expect("utf-8")
                .starts_with(PROMPT_MARK)
        );
        let open = links::open("https://doc.rust-lang.org");
        assert_eq!(written.matches(open.as_str()).count(), 1, "{written:?}");
        assert_eq!(written.matches(links::CLOSE).count(), 1, "{written:?}");
        // The agent's own escape is gone; only the link's sequences remain.
        let label = &written[written.find(&open).map(|at| at + open.len()).unwrap_or(0)..];
        assert!(label.starts_with("the]8;; docs"), "{written:?}");
        let after = &written[written.find(links::CLOSE).unwrap_or(0)..];
        assert!(after.contains(" now"));
    }
}
