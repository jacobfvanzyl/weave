//! Windows of this Mac drawn by the core in layers of its own (WVE-236, the local path). When the
//! Mac's app shows a window of its own computer, the Host's `weave-screen` hands it each captured
//! frame's IOSurface by a Mach port, with no codec and no copy, and the core sets it as the
//! contents of a CALayer placed where the Block is. The encoded stream through the page
//! ([`crate::terminals`]) stays for every other case: another Host, the iPad and iPhone, and any
//! failure here, which the page falls back from.
//!
//! The page stays in charge. It opens the screen's stream as usual, asking the Host for surfaces;
//! the Host answers with the helper's Mach service. The core substitutes a random handle specific
//! to that stream, which the page hands to [`Layers::open`]. The core resolves the handle, looks up
//! the service in the login session the Host and the app share, subscribes with a receive right of
//! its own, and takes surfaces on a thread of
//! its own, newest first, setting each in an explicit transaction. The page tells it where the
//! Block is, what of it shows and when it's hidden ([`Place`]); closing the layer gives up the
//! receive right, and the helper forgets a subscriber whose port is gone. Nothing is sent while
//! no layer is subscribed, and the page closes the stream, and with it the layer, while the Block
//! isn't on screen.
//!
//! The layers sit above the web view, in its own layer, and take no events: a layer isn't a
//! view, so clicks, scrolls and keys over the picture reach the page beneath it as before. What
//! the page draws over the Block (menus, dialogs, floating Blocks, its own notes) is cut out of
//! the picture by a mask of the rectangles that show ([`Place::pieces`]), which the page works
//! out.
//!
//! The Mach messages are `screen/Sources/SurfacePort/include/SurfacePort.h`'s; change both
//! together.

use serde::Deserialize;
use serde::Serialize;

/// A rectangle in the page's CSS pixels, from its top left.
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    fn scaled(self, by: f64) -> Self {
        Self {
            x: self.x * by,
            y: self.y * by,
            width: self.width * by,
            height: self.height * by,
        }
    }

    fn from(self, origin: Rect) -> Self {
        Self {
            x: self.x - origin.x,
            y: self.y - origin.y,
            ..self
        }
    }

    fn drawable(self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width > 0.0
            && self.height > 0.0
    }
}

/// Where a layer goes, as the page tells it: all in the page's CSS pixels from its top left.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    /// Whether anything of it shows.
    pub visible: bool,
    /// The Block's box, whose corners are rounded by `radius`.
    #[serde(rename = "box")]
    pub frame: Rect,
    #[serde(default)]
    pub radius: f64,
    /// The picture, letterboxed in the box as the page's canvas would be.
    pub picture: Rect,
    /// What of the box shows: the box clipped by what scrolls it and less what the page draws
    /// over it, as rectangles that don't overlap. None shows nothing.
    #[serde(default)]
    pub pieces: Vec<Rect>,
    /// The page's viewport (`innerWidth`, `innerHeight`), which may be shorter than the web view
    /// when WebKit insets the page below a title bar the web view extends under.
    #[serde(default)]
    pub viewport: Option<Size>,
}

/// A size in the page's CSS pixels.
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}

/// How far below the web view's top the page starts, in points: the web view's height less the
/// page's viewport's, as WebKit insets the page under a title bar. None without a viewport.
pub fn top_inset(view_height: f64, viewport: Option<Size>, zoom: f64) -> f64 {
    let Some(viewport) = viewport else {
        return 0.0;
    };
    let inset = view_height - viewport.height * zoom;
    if inset.is_finite() && inset > 0.5 && inset < view_height {
        inset
    } else {
        0.0
    }
}

/// A [`Place`] in the layers' own points: the box in the web view, and the picture and the
/// pieces that show within the box.
#[derive(Clone, Debug, PartialEq)]
pub struct Frames {
    pub visible: bool,
    pub frame: Rect,
    pub radius: f64,
    pub picture: Rect,
    pub pieces: Vec<Rect>,
}

impl Frames {
    /// `place` at `zoom` points to the CSS pixel, the web view's page zoom, in a web view whose
    /// page starts `inset` points below its top.
    pub fn of(place: &Place, zoom: f64, inset: f64) -> Self {
        let zoom = if zoom.is_finite() && zoom > 0.0 {
            zoom
        } else {
            1.0
        };
        let mut frame = place.frame.scaled(zoom);
        frame.y += inset;
        let picture = place.picture.from(place.frame).scaled(zoom);
        let radius = (place.radius * zoom).max(0.0);
        let pieces: Vec<Rect> = place
            .pieces
            .iter()
            .map(|piece| piece.from(place.frame).scaled(zoom))
            .filter(|piece| piece.drawable())
            .collect();
        Self {
            visible: place.visible
                && frame.drawable()
                && picture.drawable()
                && radius.is_finite()
                && !pieces.is_empty(),
            frame,
            radius,
            picture,
            pieces,
        }
    }
}

/// What a layer tells the page.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LayerEvent {
    /// The first picture, and each of another size: its size in pixels.
    Picture { width: u32, height: u32 },
    /// About once a second while pictures come: how many were shown since the last, how many
    /// the helper captured that this layer never saw, and the mean time from capture to the
    /// layer's contents, in milliseconds.
    Shown {
        frames: u32,
        missed: u64,
        latency_ms: f64,
    },
    /// The helper stopped sending: its port is gone.
    Ended,
}

pub use mac::Layers;

mod mac;

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::Frames;
    use super::LayerEvent;
    use super::Place;
    use super::Rect;
    use super::Size;
    use super::top_inset;

    const fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    fn place() -> Place {
        Place {
            visible: true,
            frame: rect(100.0, 50.0, 400.0, 300.0),
            radius: 8.0,
            picture: rect(100.0, 75.0, 400.0, 250.0),
            pieces: vec![rect(100.0, 50.0, 400.0, 300.0)],
            viewport: None,
        }
    }

    #[test]
    fn a_page_inset_below_a_title_bar_moves_the_box_down() {
        let viewport = Some(Size {
            width: 1060.0,
            height: 668.0,
        });
        assert_eq!(top_inset(700.0, viewport, 1.0), 32.0);
        assert_eq!(top_inset(700.0, None, 1.0), 0.0);
        // A page that fills the web view, as under the app's own title row.
        let filling = Some(Size {
            width: 1060.0,
            height: 700.0,
        });
        assert_eq!(top_inset(700.0, filling, 1.0), 0.0);
        assert_eq!(top_inset(875.0, filling, 1.25), 0.0);
        let frames = Frames::of(&place(), 1.0, 32.0);
        assert_eq!(frames.frame, rect(100.0, 82.0, 400.0, 300.0));
        // What's within the box doesn't move with it.
        assert_eq!(frames.picture, rect(0.0, 25.0, 400.0, 250.0));
    }

    #[test]
    fn the_picture_and_pieces_are_placed_within_the_box() {
        let frames = Frames::of(&place(), 1.0, 0.0);
        assert_eq!(
            frames,
            Frames {
                visible: true,
                frame: rect(100.0, 50.0, 400.0, 300.0),
                radius: 8.0,
                picture: rect(0.0, 25.0, 400.0, 250.0),
                pieces: vec![rect(0.0, 0.0, 400.0, 300.0)],
            }
        );
    }

    #[test]
    fn the_page_zoom_scales_everything() {
        let frames = Frames::of(&place(), 1.25, 0.0);
        assert_eq!(frames.frame, rect(125.0, 62.5, 500.0, 375.0));
        assert_eq!(frames.picture, rect(0.0, 31.25, 500.0, 312.5));
        assert_eq!(frames.radius, 10.0);
        // A zoom that isn't one is none.
        assert_eq!(Frames::of(&place(), 0.0, 0.0).frame, place().frame);
        assert_eq!(Frames::of(&place(), f64::NAN, 0.0).frame, place().frame);
    }

    #[test]
    fn nothing_shows_without_a_piece_a_picture_or_the_page_saying_so() {
        let covered = Place {
            pieces: vec![rect(10.0, 10.0, 0.0, 5.0)],
            ..place()
        };
        assert!(!Frames::of(&covered, 1.0, 0.0).visible);
        assert!(Frames::of(&covered, 1.0, 0.0).pieces.is_empty());
        let no_picture = Place {
            picture: Rect::default(),
            ..place()
        };
        assert!(!Frames::of(&no_picture, 1.0, 0.0).visible);
        let hidden = Place {
            visible: false,
            ..place()
        };
        assert!(!Frames::of(&hidden, 1.0, 0.0).visible);
    }

    #[test]
    fn invalid_scaled_geometry_never_reaches_core_animation() {
        let mut placement = place();
        placement.picture.width = f64::MAX;
        assert!(!Frames::of(&placement, 2.0, 0.0).visible);
        placement = place();
        placement.pieces[0].x = f64::NAN;
        assert!(!Frames::of(&placement, 1.0, 0.0).visible);
        assert!(!Frames::of(&place(), 1.0, f64::INFINITY).visible);
    }

    #[test]
    fn the_page_reads_what_the_page_writes() {
        let place: Place = serde_json::from_value(serde_json::json!({
            "visible": true,
            "box": {"x": 1, "y": 2, "width": 3, "height": 4},
            "picture": {"x": 1, "y": 2, "width": 3, "height": 4},
        }))
        .expect("a place");
        assert_eq!(place.radius, 0.0);
        assert!(place.pieces.is_empty());
        assert_eq!(
            serde_json::to_value(LayerEvent::Shown {
                frames: 60,
                missed: 0,
                latency_ms: 1.5
            })
            .expect("JSON"),
            serde_json::json!({"type": "shown", "frames": 60, "missed": 0, "latencyMs": 1.5})
        );
        assert_eq!(
            serde_json::to_value(LayerEvent::Picture {
                width: 2,
                height: 3
            })
            .expect("JSON"),
            serde_json::json!({"type": "picture", "width": 2, "height": 3})
        );
    }
}
