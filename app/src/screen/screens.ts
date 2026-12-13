// A screen shows an explicitly selected window or one dedicated virtual display. A window
// with a similar title or app is never a substitute for the one the person chose.
import type { ScreenStreamMessage, ScreenWindow } from '@/host/protocol';

/** Why a Host gave no window or no ticket for one. */
export type ScreenErrorKind =
  /** Its computer hasn't let `weave-screen` record the screen: the message says where to allow it. */
  | 'permission'
  /** It has no screens: an older Host, one off macOS, or one without `weave-screen`; or this device can't reach them. */
  | 'unavailable'
  /** No window has that id now. */
  | 'unknownWindow'
  | 'other';

export class ScreenError extends Error {
  readonly kind: ScreenErrorKind;

  constructor(kind: ScreenErrorKind, message: string) {
    super(message);
    this.name = 'ScreenError';
    this.kind = kind;
  }
}

export const screenErrorKind = (error: unknown): ScreenErrorKind => error instanceof ScreenError ? error.kind : 'other';

/** How a screen's Block stands with its stream. */
export type ScreenState =
  /** This web view can't decode either codec. */
  | { kind: 'unsupported' }
  | { kind: 'connecting' }
  /** Open, and no picture yet: the first keyframe is on its way. */
  | { kind: 'waiting'; hidden?: boolean }
  | { kind: 'showing' }
  /** The page is hidden, so the stream is closed until it shows again. */
  | { kind: 'paused' }
  /** The chosen window or its owning process is gone. */
  | { kind: 'closed' }
  /** The capture failed, or this device couldn't decode what came. */
  | { kind: 'failed'; message: string }
  | { kind: 'permission'; message: string }
  | { kind: 'unavailable'; message: string }
  /** The stream dropped for another reason, and opens again after a while. */
  | { kind: 'reconnecting'; message?: string };

/** A label and process identity picked by the person, or a Virtual Desktop without a real window id. */
export type ScreenProps = { window: number; title: string; app: string; pid?: number; ownDisplay?: boolean; desktop?: boolean; binding?: string };
export type DesktopWindows = Extract<ScreenStreamMessage, { desktop: unknown }>['desktop'];

/** The windows as a picker lists them: on screen first, each group in the Host's order, front to back. */
export const windowsInOrder = (windows: readonly ScreenWindow[]): ScreenWindow[] =>
  [...windows.filter(({ onScreen }) => onScreen), ...windows.filter(({ onScreen }) => !onScreen)];

/** A window's name in a list or a Block's rail: its app, and its title when it has one. */
export const windowName = ({ app, title }: Pick<ScreenWindow, 'app' | 'title'>) => title && title !== app ? `${app} — ${title}` : app || 'Window';
