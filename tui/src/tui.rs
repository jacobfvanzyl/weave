//! Terminal mode setup, teardown, and drawing each frame.
//!
//! Fullscreen (the default, as in Codex) takes the alternate screen and draws everything,
//! with mouse reporting on for wheel scrolling and selection. Inline keeps a viewport below
//! the shell prompt and writes finished history into the terminal's native scrollback.

use std::collections::VecDeque;
use std::io;
use std::io::Stdout;
use std::io::Write;
use std::io::stdout;
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;

use base64::Engine;
use crossterm::Command;
use crossterm::cursor::MoveTo;
use crossterm::cursor::SetCursorStyle;
use crossterm::cursor::Show;
use crossterm::event;
use crossterm::event::DisableBracketedPaste;
use crossterm::event::DisableFocusChange;
use crossterm::event::EnableBracketedPaste;
use crossterm::event::EnableFocusChange;
use crossterm::event::KeyboardEnhancementFlags;
use crossterm::event::PopKeyboardEnhancementFlags;
use crossterm::event::PushKeyboardEnhancementFlags;
use crossterm::execute;
use crossterm::queue;
use crossterm::terminal::BeginSynchronizedUpdate;
use crossterm::terminal::Clear;
use crossterm::terminal::ClearType;
use crossterm::terminal::EndSynchronizedUpdate;
use crossterm::terminal::EnterAlternateScreen;
use crossterm::terminal::LeaveAlternateScreen;
use crossterm::terminal::disable_raw_mode;
use crossterm::terminal::enable_raw_mode;
use crossterm::terminal::supports_keyboard_enhancement;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::Position;
use ratatui::layout::Rect;
use ratatui::layout::Size;

use crate::custom_terminal::Frame;
use crate::custom_terminal::Terminal;
use crate::graphics::Graphics;
use crate::graphics::Images;
use crate::graphics::Placement;
use crate::highlight;
use crate::insert_history::insert_history_lines;
use crate::insert_history::make_room_above;
use crate::insert_history::repaint_tail;
use crate::notify;
use crate::notify::NotifyMethod;
use crate::palette;
use crate::palette::Palette;
use crate::program_status;
use crate::program_status::Status;
use crate::program_status::Support;
use crate::resume;
use crate::vim::CursorShape;
use crate::wrapping::DisplayLine;
use crate::wrapping::wrap_line;

/// Rows always left above the viewport so history can scroll through a valid region.
const HISTORY_ROWS_RESERVED: u16 = 2;
/// Disambiguated keys let Shift+Enter insert a newline instead of submitting. Release
/// events stay off: one arriving after exit would land in the shell as stray input.
const KEYBOARD_FLAGS: KeyboardEnhancementFlags =
    KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES
        .union(KeyboardEnhancementFlags::REPORT_ALTERNATE_KEYS);

/// How long to wait for in-flight input when leaving raw mode.
const INPUT_DRAIN_WINDOW: Duration = Duration::from_millis(30);
/// Larger copies are refused rather than sent through OSC 52, as in Codex.
const OSC52_MAX_BYTES: usize = 100_000;

/// How weave uses the terminal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScreenMode {
    /// The alternate screen, with weave drawing and scrolling the transcript itself.
    Fullscreen,
    /// A viewport below the shell prompt; finished history goes to native scrollback.
    Inline,
}

pub struct Tui {
    terminal: Terminal<CrosstermBackend<Stdout>>,
    mode: ScreenMode,
    last_screen: Size,
    keyboard_enhanced: bool,
    /// Inline mode with a full-screen overlay (the Ctrl+T transcript) open: the inline
    /// viewport to go back to.
    overlay_from: Option<Rect>,
    notify: NotifyMethod,
    /// The title last set, once weave has taken the title over.
    title: Option<String>,
    /// The cursor shape last set, while weave has changed it from the terminal's own.
    cursor_shape: Option<CursorShape>,
    /// The terminal takes program status reports (OSC 7501), as it said at startup.
    program_status: Option<Support>,
    /// The status last reported.
    status: Option<Status>,
    /// The working directory last reported (OSC 7).
    directory: Option<PathBuf>,
    /// The terminal's Program Resume token, when it takes resume reports (WVE-254).
    resume_token: Option<String>,
    /// The thread and directory last reported to resume on.
    resumed: Option<(String, PathBuf)>,
    /// Inline: history has reached the bottom of the screen, so the viewport belongs there.
    filled: bool,
    /// Inline: the viewport ended above the bottom of a filled screen, and that was logged.
    gap: bool,
    /// Inline: repaint the screen from the newest history when the terminal resizes it, as the
    /// Rex transcript pane does, which Rex resizes whenever its composer grows or shrinks.
    repaints: bool,
    /// The rows of history written last, for repainting.
    tail: VecDeque<DisplayLine>,
    /// The terminal draws images, as it said at startup.
    graphics: Option<Graphics>,
    /// The images weave holds in the terminal, and the ones it should from the next frame.
    images: Images,
    wanted_images: Vec<Placement>,
}

impl Tui {
    /// Set up the terminal; with `images`, find out whether it draws them.
    pub fn init(mode: ScreenMode, images: bool) -> io::Result<Self> {
        enable_raw_mode()?;
        install_panic_hook(mode);
        // Ask the terminal about itself before anything else reads input.
        let ask = images && Graphics::worth_asking(|name| std::env::var(name).ok());
        let mut questions = program_status::QUERY.to_vec();
        if ask {
            questions.extend_from_slice(crate::graphics::QUERY);
        }
        let replies = palette::probe(&questions);
        // A pane Rex hasn't given the person's theme yet doesn't say; the TUI that started it
        // passes its own colors on.
        let palette = Palette::from_replies(&replies)
            .or_inherited(std::env::var(palette::INHERITED).ok().as_deref());
        tracing::info!(?palette, "terminal palette");
        palette::set(palette);
        let graphics = ask.then(|| Graphics::from_replies(&replies)).flatten();
        tracing::info!(?graphics, "terminal graphics");
        let program_status = Support::from_replies(&replies);
        tracing::info!(?program_status, "terminal program status");
        highlight::warm_up();
        if mode == ScreenMode::Fullscreen {
            // Entered before the keyboard flags are pushed: some terminals keep a separate
            // flag stack per screen.
            execute!(stdout(), EnterAlternateScreen, EnableMouseReporting)?;
        }
        // Focus reports tell weave when to send notifications.
        execute!(stdout(), EnableBracketedPaste, EnableFocusChange)?;
        let keyboard_enhanced = supports_keyboard_enhancement().unwrap_or(false);
        if keyboard_enhanced {
            execute!(stdout(), PushKeyboardEnhancementFlags(KEYBOARD_FLAGS))?;
        }
        let backend = CrosstermBackend::new(stdout());
        let terminal = match mode {
            ScreenMode::Fullscreen => Terminal::with_cursor_position(backend, Position::ORIGIN),
            ScreenMode::Inline => Terminal::new(backend)?,
        };
        let last_screen = terminal.size()?;
        Ok(Self {
            terminal,
            mode,
            last_screen,
            keyboard_enhanced,
            overlay_from: None,
            notify: NotifyMethod::detect(),
            title: None,
            cursor_shape: None,
            program_status,
            status: None,
            directory: None,
            resume_token: None,
            resumed: None,
            filled: false,
            gap: false,
            repaints: false,
            tail: VecDeque::new(),
            graphics,
            images: Images::default(),
            wanted_images: Vec::new(),
        })
    }

    /// Whether the terminal draws images.
    pub fn shows_images(&self) -> bool {
        self.graphics.is_some()
    }

    /// The size of a cell in pixels, when the terminal draws images and says.
    pub fn cell_size(&self) -> Option<Size> {
        let graphics = self.graphics?;
        crossterm::terminal::window_size()
            .ok()
            .filter(|window| window.columns > 0 && window.rows > 0)
            .map(|window| Size::new(window.width / window.columns, window.height / window.rows))
            .filter(|cell| cell.width > 0 && cell.height > 0)
            .or(graphics.cell)
    }

    /// Hold `wanted` in the terminal from the next frame on, for placeholders to show.
    pub fn set_images(&mut self, wanted: Vec<Placement>) {
        self.wanted_images = wanted;
    }

    /// Send, place and delete images so the terminal holds the ones wanted. Inline mode's
    /// overlay is on the alternate screen, which keeps images of its own, so they wait.
    fn sync_images(&mut self) -> io::Result<()> {
        if self.graphics.is_none() || self.overlay_from.is_some() {
            return Ok(());
        }
        let sequences = self.images.sync(&self.wanted_images);
        self.terminal.backend_mut().write_all(sequences.as_bytes())
    }

    /// Inline mode: open a full-screen overlay on the alternate screen, as Codex opens its
    /// transcript pager, leaving the shell's screen and scrollback untouched beneath it.
    pub fn enter_overlay(&mut self) -> io::Result<()> {
        if self.mode == ScreenMode::Fullscreen || self.overlay_from.is_some() {
            return Ok(());
        }
        self.overlay_from = Some(self.terminal.viewport_area);
        execute!(stdout(), EnterAlternateScreen, EnableMouseReporting)
    }

    /// Close the overlay and repaint the inline viewport where it was.
    pub fn leave_overlay(&mut self) -> io::Result<()> {
        let Some(area) = self.overlay_from.take() else {
            return Ok(());
        };
        execute!(stdout(), DisableMouseReporting, LeaveAlternateScreen)?;
        // The terminal restores the main screen; the viewport's rows are cleared and drawn
        // again in full, leaving history above them as it was.
        self.terminal.set_viewport_area(area);
        self.terminal.replace_viewport_area(area)
    }

    /// Draw the cursor as `shape`, or as the terminal's own with `None`.
    pub fn set_cursor_shape(&mut self, shape: Option<CursorShape>) {
        if shape == self.cursor_shape {
            return;
        }
        self.cursor_shape = shape;
        let style = match shape {
            None => SetCursorStyle::DefaultUserShape,
            Some(CursorShape::Block) => SetCursorStyle::SteadyBlock,
            Some(CursorShape::Bar) => SetCursorStyle::SteadyBar,
            Some(CursorShape::Underline) => SetCursorStyle::SteadyUnderScore,
        };
        let _ = execute!(stdout(), style);
    }

    /// Raise a desktop notification (or ring the bell) saying `message`, unless the terminal
    /// notifies from the program status.
    pub fn notify(&mut self, message: &str) {
        let sequence = self.notify.sequence(message);
        if !sequence.is_empty() {
            self.write_raw(&sequence);
        }
    }

    /// Set the window title, saving the shell's own the first time.
    pub fn set_title(&mut self, title: &str) {
        if self.title.as_deref() == Some(title) {
            return;
        }
        let mut sequence = String::new();
        if self.title.is_none() {
            sequence.push_str(notify::PUSH_TITLE);
        }
        sequence.push_str(&notify::title_sequence(title));
        self.write_raw(&sequence);
        self.title = Some(title.to_owned());
    }

    /// Report what the thread is doing to a terminal that takes it, or clear the report with
    /// `None`.
    pub fn set_program_status(&mut self, status: Option<Status>) {
        let Some(support) = &self.program_status else {
            return;
        };
        if status == self.status {
            return;
        }
        let sequence = support.sequence(status.as_ref());
        self.write_raw(&sequence);
        self.status = status;
    }

    /// Inline: repaint the screen from the newest history whenever the terminal resizes it,
    /// rather than trust where the terminal moved it (WVE-261).
    pub fn set_repaints_on_resize(&mut self, repaints: bool) {
        self.repaints = repaints;
    }

    /// Report resume commands to the terminal with `token`, its `OSC7577_TOKEN`.
    pub fn set_resume_token(&mut self, token: Option<String>) {
        self.resume_token = token;
    }

    /// Tell the terminal to bring the TUI back on `thread`, in its directory, after the terminal
    /// restarts, or not to bring it back; written only when that changes (WVE-254).
    pub fn set_resume(&mut self, resume: Option<(&str, &Path)>) {
        let Some(token) = &self.resume_token else {
            return;
        };
        let wanted = resume.map(|(thread, cwd)| (thread.to_owned(), cwd.to_owned()));
        if wanted == self.resumed {
            return;
        }
        let (pid, time) = (std::process::id(), resume_time());
        let sequence = match &wanted {
            Some((thread, cwd)) => {
                resume::report(token, pid, time, &resume::command(thread), Some(cwd))
                    .unwrap_or_else(|| resume::clear(token, pid, time))
            }
            None => resume::clear(token, pid, time),
        };
        self.write_raw(&sequence);
        self.resumed = wanted;
    }

    /// Tell the terminal not to bring the TUI back: for when the person ends it, not when the
    /// terminal goes, whose restart is what the report is for.
    pub fn clear_resume(&mut self) {
        if let Some(token) = &self.resume_token
            && self.resumed.take().is_some()
        {
            let sequence = resume::clear(token, std::process::id(), resume_time());
            self.write_raw(&sequence);
        }
    }

    /// Report `directory` as the terminal's working directory.
    pub fn set_directory(&mut self, directory: &Path) {
        if self.directory.as_deref() == Some(directory) {
            return;
        }
        if let Some(sequence) = notify::directory_sequence(directory) {
            self.write_raw(&sequence);
        }
        self.directory = Some(directory.to_owned());
    }

    fn write_raw(&mut self, sequence: &str) {
        let backend = self.terminal.backend_mut();
        if let Err(error) = backend
            .write_all(sequence.as_bytes())
            .and_then(|()| backend.flush())
        {
            tracing::warn!(%error, "failed to write to the terminal");
        }
    }

    pub fn overlay_open(&self) -> bool {
        self.overlay_from.is_some()
    }

    pub fn mode(&self) -> ScreenMode {
        self.mode
    }

    pub fn size(&self) -> io::Result<Size> {
        self.terminal.size()
    }

    /// Fullscreen: draw the whole screen, repainting it in full after a resize.
    pub fn draw_screen<F>(&mut self, render: F) -> io::Result<()>
    where
        F: FnOnce(&mut Frame<'_>),
    {
        let screen = self.terminal.size()?;
        let area = Rect::new(0, 0, screen.width, screen.height);
        queue!(self.terminal.backend_mut(), BeginSynchronizedUpdate)?;
        let mut result = self.sync_images();
        if result.is_ok() && area != self.terminal.viewport_area {
            result = self.terminal.replace_viewport_area(area);
        }
        if result.is_ok() {
            result = self.terminal.draw(render);
        }
        queue!(self.terminal.backend_mut(), EndSynchronizedUpdate)?;
        self.terminal.backend_mut().flush()?;
        self.last_screen = screen;
        result
    }

    /// Put `text` on the clipboard: through `pbcopy` on a local Mac, otherwise by asking the
    /// terminal with OSC 52 (wrapped for tmux), which also reaches the client over SSH.
    pub fn copy(&mut self, text: &str) {
        if let Err(error) = self.try_copy(text) {
            tracing::warn!("{error}");
        }
    }

    /// [`Self::copy`], saying why it couldn't.
    pub fn try_copy(&mut self, text: &str) -> Result<(), String> {
        let remote =
            std::env::var_os("SSH_CONNECTION").is_some() || std::env::var_os("SSH_TTY").is_some();
        if cfg!(target_os = "macos") && !remote && copy_with_pbcopy(text).is_ok() {
            return Ok(());
        }
        if text.len() > OSC52_MAX_BYTES {
            return Err(format!(
                "{} bytes is too much to copy through the terminal (OSC 52 takes {OSC52_MAX_BYTES})",
                text.len()
            ));
        }
        let encoded = base64::engine::general_purpose::STANDARD.encode(text);
        let sequence = if std::env::var_os("TMUX").is_some() {
            format!("\x1bPtmux;\x1b\x1b]52;c;{encoded}\x07\x1b\\")
        } else {
            format!("\x1b]52;c;{encoded}\x07")
        };
        let backend = self.terminal.backend_mut();
        backend
            .write_all(sequence.as_bytes())
            .and_then(|()| backend.flush())
            .map_err(|error| format!("failed to copy through OSC 52: {error}"))
    }

    /// Write `history` into scrollback, fit the viewport to `height`, and draw it.
    pub fn draw<F>(&mut self, history: Vec<DisplayLine>, height: u16, render: F) -> io::Result<()>
    where
        F: FnOnce(&mut Frame<'_>),
    {
        let screen = self.terminal.size()?;
        queue!(self.terminal.backend_mut(), BeginSynchronizedUpdate)?;
        let result = self
            .sync_images()
            .and_then(|()| self.update_and_draw(screen, history, height, render));
        queue!(self.terminal.backend_mut(), EndSynchronizedUpdate)?;
        self.terminal.backend_mut().flush()?;
        self.last_screen = screen;
        result
    }

    fn update_and_draw<F>(
        &mut self,
        screen: Size,
        history: Vec<DisplayLine>,
        height: u16,
        render: F,
    ) -> io::Result<()>
    where
        F: FnOnce(&mut Frame<'_>),
    {
        let max_height = screen.height.saturating_sub(HISTORY_ROWS_RESERVED).max(1);
        let width = usize::from(screen.width);
        if self.repaints && self.filled && screen != self.last_screen {
            let tail: Vec<DisplayLine> = rewrap(self.tail.iter().cloned(), width);
            repaint_tail(
                &mut self.terminal,
                screen,
                height.clamp(1, max_height),
                &tail,
            )?;
        }
        let mut area = self.terminal.viewport_area;
        area.width = screen.width;
        area.height = height.clamp(1, max_height);
        if area.bottom() > screen.height {
            // Growing past the bottom pushes the oldest history up. When the terminal itself
            // shrank, it already moved that content, so only re-anchor.
            if screen.height >= self.last_screen.height {
                make_room_above(
                    &mut self.terminal,
                    area.top(),
                    area.bottom() - screen.height,
                )?;
            }
            area.y = screen.height - area.height;
        }
        if area != self.terminal.viewport_area {
            self.terminal.replace_viewport_area(area)?;
        }

        let history = rewrap(history, width);
        if self.repaints {
            self.tail.extend(history.iter().cloned());
            let extra = self.tail.len().saturating_sub(TAIL_ROWS);
            self.tail.drain(..extra);
        }
        insert_history_lines(&mut self.terminal, &history)?;
        self.note_gap(screen, area, height, history.len());
        self.terminal.draw(render)?;
        // Once history fills the screen, the hidden cursor waits on the bottom row. Ghostty
        // pulls rows back from scrollback when the pane grows only with the cursor there, and
        // never trims the cursor's row when it shrinks, so either way the rows above the screen
        // are the tail's, as `repaint_tail` takes them to be; elsewhere, a taller pane got blank
        // rows at the bottom and the repaint drew rows scrollback already had (WVE-261).
        if self.repaints && self.terminal.viewport_area.bottom() >= screen.height {
            self.terminal
                .set_cursor_position(Position::new(0, screen.height.saturating_sub(1)))?;
        }
        Ok(())
    }

    /// Log, once each time, the viewport ending above the bottom of a screen that history has
    /// filled: blank rows nothing fills until more output comes, which the Rex transcript pane
    /// sometimes shows after a turn and no test has reproduced (WVE-261).
    fn note_gap(&mut self, screen: Size, asked: Rect, height: u16, written: usize) {
        let viewport = self.terminal.viewport_area;
        if viewport.bottom() >= screen.height {
            self.filled = true;
            self.gap = false;
            return;
        }
        if self.filled && !self.gap {
            self.gap = true;
            tracing::info!(
                ?screen,
                last_screen = ?self.last_screen,
                ?asked,
                ?viewport,
                height,
                written,
                "the inline viewport left blank rows below it"
            );
        }
    }

    /// Restore the terminal. Inline mode clears the viewport so the shell resumes right after
    /// history; fullscreen returns to the screen as it was before weave started.
    pub fn exit(mut self) {
        self.set_cursor_shape(None);
        // Clear weave's title, then restore the shell's where the terminal saved it.
        if self.title.take().is_some() {
            let sequence = format!("{}{}", notify::title_sequence(""), notify::POP_TITLE);
            self.write_raw(&sequence);
        }
        // The thread's status goes with weave, and the directory goes back to the shell's.
        self.set_program_status(None);
        if self.directory.is_some()
            && let Ok(directory) = std::env::current_dir()
        {
            self.set_directory(&directory);
        }
        if self.overlay_from.take().is_some() {
            let _ = execute!(stdout(), DisableMouseReporting, LeaveAlternateScreen);
        }
        // Back on the screen that holds them: inline mode's would keep them after weave leaves.
        let images = self.images.clear();
        self.write_raw(&images);
        if self.mode == ScreenMode::Inline {
            let top = self.terminal.viewport_area.y;
            let _ = queue!(
                self.terminal.backend_mut(),
                MoveTo(0, top),
                Clear(ClearType::FromCursorDown)
            );
            let _ = self.terminal.backend_mut().flush();
        }
        restore(self.keyboard_enhanced, self.mode);
    }
}

/// Clear the screen and its scrollback, and put the cursor at the top: the Rex transcript
/// pane, before replaying the thread at its new width, so no row is left at the old one
/// (WVE-261). The screen goes first, as a terminal may push it into scrollback.
pub fn clear_screen_and_scrollback() {
    let _ = execute!(
        stdout(),
        Clear(ClearType::All),
        Clear(ClearType::Purge),
        MoveTo(0, 0)
    );
}

/// The rows of history kept for repainting: more than any screen is tall.
const TAIL_ROWS: usize = 400;

/// Lines were wrapped when created; re-wrap any the terminal has since become too narrow for,
/// which loses their links.
fn rewrap(history: impl IntoIterator<Item = DisplayLine>, width: usize) -> Vec<DisplayLine> {
    history
        .into_iter()
        .flat_map(|row| {
            let mut wrapped = wrap_line(&row.line, width);
            if wrapped.len() == 1
                && let Some(line) = wrapped.pop()
            {
                return vec![DisplayLine { line, ..row }];
            }
            // A prompt's mark stays on its first row.
            wrapped
                .into_iter()
                .enumerate()
                .map(|(index, line)| DisplayLine {
                    prompt: row.prompt && index == 0,
                    ..DisplayLine::plain(line)
                })
                .collect()
        })
        .collect()
}

/// Now, in seconds since the Unix epoch, as a resume report dates itself.
fn resume_time() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

fn copy_with_pbcopy(text: &str) -> io::Result<()> {
    let mut child = std::process::Command::new("pbcopy")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(text.as_bytes())?;
    }
    let status = child.wait()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other(format!("pbcopy exited with {status}")))
    }
}

/// Mouse reporting for presses, drags while a button is held, and the wheel, in SGR form.
/// Unlike crossterm's `EnableMouseCapture`, plain motion stays off, so moving the pointer
/// doesn't wake the app.
struct EnableMouseReporting;

impl Command for EnableMouseReporting {
    fn write_ansi(&self, f: &mut impl std::fmt::Write) -> std::fmt::Result {
        f.write_str("\x1b[?1000h\x1b[?1002h\x1b[?1006h")
    }

    #[cfg(windows)]
    fn execute_winapi(&self) -> io::Result<()> {
        crossterm::event::EnableMouseCapture.execute_winapi()
    }
}

struct DisableMouseReporting;

impl Command for DisableMouseReporting {
    fn write_ansi(&self, f: &mut impl std::fmt::Write) -> std::fmt::Result {
        f.write_str("\x1b[?1006l\x1b[?1002l\x1b[?1000l")
    }

    #[cfg(windows)]
    fn execute_winapi(&self) -> io::Result<()> {
        crossterm::event::DisableMouseCapture.execute_winapi()
    }
}

fn restore(keyboard_enhanced: bool, mode: ScreenMode) {
    // Popped before leaving the alternate screen, where the flags were pushed.
    if keyboard_enhanced {
        let _ = execute!(stdout(), PopKeyboardEnhancementFlags);
    }
    if mode == ScreenMode::Fullscreen {
        let _ = execute!(stdout(), DisableMouseReporting, LeaveAlternateScreen);
    }
    let _ = execute!(stdout(), DisableBracketedPaste, DisableFocusChange, Show);
    // Consume input already in flight (such as the tail of the quitting keystroke) while still
    // in raw mode, so the shell never receives it.
    while event::poll(INPUT_DRAIN_WINDOW).unwrap_or(false) {
        if event::read().is_err() {
            break;
        }
    }
    let _ = disable_raw_mode();
}

fn install_panic_hook(mode: ScreenMode) {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        // Popping is harmless when nothing was pushed.
        restore(true, mode);
        previous(info);
    }));
}
