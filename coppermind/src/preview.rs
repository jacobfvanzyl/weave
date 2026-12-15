use std::fmt::Write as _;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;

use crate::Cell;
use crate::Content;

pub(super) struct ReadingCopies {
    markdown: String,
    html: String,
}

// Display Markdown source as text. No remote references or active markup
// from a note should become active in the standalone HTML copy.
fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

impl ReadingCopies {
    pub fn new(title: &str) -> Self {
        let heading = if title.is_empty() {
            "Untitled note"
        } else {
            title
        };
        let title = escape(heading);
        Self {
            markdown: format!("# {heading}\n"),
            html: format!(
                r#"<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title}</title><style>body{{font:17px/1.55 system-ui;max-width:46rem;margin:2rem auto;padding:0 1rem;overflow-wrap:anywhere}}img{{max-width:100%;height:auto}}figure{{margin:1rem 0}}p,figcaption{{white-space:pre-wrap}}</style></head><body><h1>{title}</h1>"#
            ),
        }
    }

    pub fn append(&mut self, cell: &Cell) {
        if !cell.title.is_empty() {
            let _ = writeln!(self.markdown, "\n## {}", cell.title);
            let _ = write!(self.html, "<h2>{}</h2>", escape(&cell.title));
        }
        match &cell.content {
            Content::Text(source) => {
                let _ = writeln!(self.markdown, "\n{source}");
                let _ = write!(self.html, "<p>{}</p>", escape(source));
            }
            Content::Ink(ink) => {
                let _ = writeln!(
                    self.markdown,
                    "\n![Drawing](assets/{}.png)\n\n{}",
                    cell.id, ink.caption
                );
                self.html
                    .push_str(r#"<figure><img alt="Drawing" src="data:image/png;base64,"#);
                STANDARD.encode_string(&ink.png, &mut self.html);
                let _ = write!(
                    self.html,
                    "\"><figcaption>{}</figcaption></figure>",
                    escape(&ink.caption)
                );
            }
        }
    }

    pub fn finish(mut self) -> (String, String) {
        self.html.push_str("</body></html>\n");
        (self.markdown, self.html)
    }
}
