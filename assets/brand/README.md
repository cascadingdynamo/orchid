# Orchid brand kit

The owner's brand kit, unchanged. Each logo comes in three versions, as SVG and as a PNG at twice the size:

- with its own light background (`#faf9fc`)
- transparent, for light backgrounds (`-transparent`)
- transparent with a light wordmark, for dark backgrounds (`-dark`)

| File | Use |
|---|---|
| `orchid-horizontal` | Banners and the README header (1200×420). On dark backgrounds use `-dark`, whose wordmark is light (`#F5F1FA`, tagline `#C0B5D0`). |
| `orchid-stacked` | Square-ish spaces such as social cards (760×530). |
| `orchid-icon` | The flower alone: the Discord bot avatar, the favicon, small marks (360×360). |

The SVG wordmark names the Inter font. Where Inter isn't installed it falls back to another font, so use the PNGs wherever the exact look matters.

The dashboard (`orchid supervise --dashboard`) serves `orchid-icon-transparent.svg` as its favicon and header icon from a copy in `src/dashboard-icon.ts`, since `dist/` ships without `assets/`; a test fails if the copy and this file differ. The petals' thin `#faf9fc` outline is a knockout in the background colour, so the dashboard draws it in the page background (`#292039` in the dark theme). Its colours are the palette below: the light-background roles in a light theme, and Ink as the background with the two on-dark roles in a dark theme.

## Palette

| Role | Colour |
|---|---|
| Deep purple | `#563579` |
| Purple | `#8060b7` |
| Light purple | `#a78bd4` |
| Lavender | `#ad96d2` |
| Pale purple | `#d7c5ee` |
| Tint | `#f5eafc` |
| Background | `#faf9fc` |
| Gold accent | `#e3c16c` |
| Ink | `#292039` |
| Muted text | `#756A83` |
| Ink on dark backgrounds | `#F5F1FA` |
| Muted text on dark backgrounds | `#C0B5D0` |
