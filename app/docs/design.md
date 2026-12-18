# Controls, typography and motion

Paths and commands use the app directory as their starting point.

- Loading and running work use `Spinner`, an eight-bar waveform in the active theme. Give a
  standalone wave an accessible label, or use `aria-hidden` beside a label that already names
  the work. `<Button busy={…}>` shows it and disables repeated clicks. Reduce Motion leaves
  the bars still. Waiting and unread indicators keep their distinct dots.
- Typography and fonts follow shadcn `base-mira` with Rex's hierarchy as reference (WVE-267,
  `src/styles.css`): bundled `@fontsource-variable/geist` (`Geist Variable`) is `--font-sans` and
  `--font-heading` for the app shell and thread prose, while `"JetBrains Mono Nerd Font"` stays
  `--font-mono` (inline code, code blocks, diffs, Host-run terminal output) and Terminal Blocks.
  Use Tailwind's standard type scale (`text-xs` / `text-xs/relaxed` for chrome, secondary labels
  and tool rows, `text-sm` / `text-sm/relaxed` for titles, thread prose and the composer,
  `text-base`/`text-lg` for Markdown `##`/`#`, and `base-mira`'s `text-[0.625rem]` on micro badges
  and shortcuts); `src/type-scale.test.tsx` guards the font split and rejects off-scale arbitrary
  sizes.
