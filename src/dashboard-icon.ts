// The brand flower (assets/brand/orchid-icon-transparent.svg, copied verbatim), embedded so the
// dashboard serves its favicon and header icon itself: dist/ ships without assets/, and the page
// makes no outside requests. A test keeps this copy identical to the brand kit file.
export const ORCHID_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="360" viewBox="0 0 360 360">
<g transform="translate(180 192)">
<!-- rear sepals -->
<path d="M-20 4 C-45 -32 -51 -85 -29 -113 C-13 -135 16 -135 33 -113 C54 -86 43 -34 20 4Z" fill="#8060b7"/>
<path d="M-9 8 C-45 9 -105 29 -106 64 C-107 94 -72 111 -43 96 C-15 82 -5 44 -9 8Z" fill="#8060b7"/>
<path d="M9 8 C45 9 105 29 106 64 C107 94 72 111 43 96 C15 82 5 44 9 8Z" fill="#8060b7"/>
<!-- dominant overlapping petals -->
<path d="M-7 -4 C-23 -22 -22 -52 -39 -76 C-59 -108 -91 -110 -119 -91 C-151 -69 -158 -27 -143 9 C-130 43 -96 65 -65 59 C-36 54 -20 23 -7 -4Z" fill="#a78bd4" stroke="#faf9fc" stroke-width="4" stroke-linejoin="round"/>
<path d="M7 -4 C23 -22 22 -52 39 -76 C59 -108 91 -110 119 -91 C151 -69 158 -27 143 9 C130 43 96 65 65 59 C36 54 20 23 7 -4Z" fill="#a78bd4" stroke="#faf9fc" stroke-width="4" stroke-linejoin="round"/>
<!-- petal veins -->
<g fill="none" stroke="#d7c5ee" stroke-width="2.5" stroke-linecap="round" opacity="0.82">
<path d="M-24 -8 Q-69 -32 -128 -37 M-30 -15 Q-67 -51 -94 -82 M-30 0 Q-76 17 -113 9"/>
<path d="M24 -8 Q69 -32 128 -37 M30 -15 Q67 -51 94 -82 M30 0 Q76 17 113 9"/>
</g>
<g fill="none" stroke="#ad96d2" stroke-width="2.3" stroke-linecap="round">
<path d="M0 -26 Q-8 -64 0 -109 M-11 -35 Q-24 -69 -17 -96 M11 -35 Q24 -69 17 -96"/>
<path d="M-35 53 Q-52 77 -76 83 M35 53 Q52 77 76 83"/>
</g>
<!-- compact three-lobed labellum -->
<path d="M-13 2 C-28 -8 -39 5 -37 23 C-35 40 -21 48 -11 40 C-25 31 -25 15 -13 12 L13 12 C25 15 25 31 11 40 C21 48 35 40 37 23 C39 5 28 -8 13 2Z" fill="#563579"/>
<path d="M-23 37 Q-12 30 0 37 Q12 30 23 37 Q30 44 18 57 Q0 77 -18 57 Q-30 44 -23 37Z" fill="#563579" stroke="#faf9fc" stroke-width="3"/>
<path d="M-9 26 Q0 19 9 26 L5 40 Q0 45 -5 40Z" fill="#e3c16c"/>
<path d="M-10 -3 Q-10 -16 0 -17 Q10 -16 10 -3 Q8 6 0 8 Q-8 6 -10 -3Z" fill="#f5eafc" stroke="#563579" stroke-width="2"/>
</g>
</svg>`;

// The petals' thin #faf9fc outline is a knockout in the brand's light background colour. On a dark
// page it would show as light edges, so both uses below tag it and let it take the background.
const KNOCKOUT = 'stroke="#faf9fc"';
const tagKnockout = (svg: string) => svg.replaceAll(KNOCKOUT, `class="knockout" ${KNOCKOUT}`);

/** The favicon: the brand file, plus a dark-scheme rule that draws the outline in the dark page background. */
export const ORCHID_FAVICON_SVG = tagKnockout(ORCHID_ICON_SVG).replace(
  /^(<svg[^>]*>)/,
  "$1<style>@media (prefers-color-scheme:dark){.knockout{stroke:#292039}}</style>",
);

/** The header icon, inline at a fixed 32×32; the page's CSS strokes `.knockout` with var(--bg). */
export const ORCHID_HEADER_SVG = tagKnockout(ORCHID_ICON_SVG).replace(
  /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="360" height="360"/,
  '<svg class="logo" width="32" height="32" aria-hidden="true" focusable="false"',
);
