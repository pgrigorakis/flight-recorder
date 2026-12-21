# Third-party notices

This repository does not choose a licence for itself. The notices below cover the
third-party material it contains or references.

## Firstmate design tokens and component CSS

The paper/ink design tokens (`--paper`, `--ink`, badge, button, sign, card, and
paper-texture component patterns) in `public/styles.css` are adapted from the
Bearings board template of Firstmate.

```
MIT License

Copyright (c) 2026 Kun Chen
```

Source: https://github.com/kunchenguid/firstmate (`.agents/skills/bearings/assets/board-template.html`).

## Fonts

The app references three font families by name: Chango, Jost, and JetBrains Mono.
No font files are bundled. They are fetched at runtime from Google Fonts
(https://fonts.googleapis.com) when the page loads, and the CSS falls back to
system fonts when offline. Each family is distributed under the SIL Open Font
License 1.1 by its respective authors.