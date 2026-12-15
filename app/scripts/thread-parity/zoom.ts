import { layouts } from './samples';

// Same display area at a new page scale. Match both the narrower CSS viewport and
// the denser backing image. The two gutters are part of the scaled page. AppKit
// and Electron exercise the native zoom controls separately.
export const tickScale = Math.sqrt(1.2);
export const tickLayouts = layouts.map(({ name, width, dark }) => ({
  name, dark, width: Math.round((width + 24) / tickScale) - 24,
}));
