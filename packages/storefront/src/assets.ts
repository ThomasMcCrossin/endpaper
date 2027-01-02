type Rgb = [number, number, number];

const DEFAULT_ACCENT = "#2f5d50";
// Deliberately a little closer to mid-grey than the real page backgrounds, to leave contrast margin.
const LIGHT_BACKDROP: Rgb = [240, 237, 231];
const DARK_BACKDROP: Rgb = [38, 35, 33];

function parseAccent(value: string): Rgb | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (!match) return null;
  const hex = match[1]!.length === 3 ? match[1]!.replace(/./g, "$&$&") : match[1]!;
  return [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: Rgb, b: Rgb): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

/** The accent, shifted toward black or white until it reads as text on `backdrop`. */
function readableOn(accent: Rgb, backdrop: Rgb, toward: number): Rgb {
  for (let step = 0; step <= 20; step++) {
    const mixed = accent.map((c) => Math.round(c + ((toward - c) * step) / 20)) as Rgb;
    if (contrast(mixed, backdrop) >= 4.5) return mixed;
  }
  return [toward, toward, toward];
}

const hex = (rgb: Rgb) => `#${rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;

export function themeCss(accentValue: string): string {
  const accent = parseAccent(accentValue) ?? parseAccent(DEFAULT_ACCENT)!;
  const white: Rgb = [255, 255, 255];
  const black: Rgb = [0, 0, 0];
  const on = contrast(accent, white) >= contrast(accent, black) ? white : black;
  const light = readableOn(accent, LIGHT_BACKDROP, 0);
  const dark = readableOn(accent, DARK_BACKDROP, 255);
  return `:root{--accent:${hex(accent)};--on-accent:${hex(on)};--accent-text:light-dark(${hex(light)},${hex(dark)})}\n`;
}

export const BASE_CSS = `
*,*::before,*::after{box-sizing:border-box;min-width:0}
:root{color-scheme:light dark;
--paper:light-dark(oklch(0.98 0.008 85),oklch(0.19 0.008 60));
--surface:light-dark(oklch(1 0 none),oklch(0.23 0.008 60));
--ink:light-dark(oklch(0.24 0.012 60),oklch(0.93 0.01 85));
--muted:light-dark(oklch(0.45 0.015 60),oklch(0.76 0.012 85));
--line:light-dark(oklch(0.86 0.012 80),oklch(0.36 0.01 60));
--field-line:light-dark(oklch(0.58 0.012 70),oklch(0.62 0.01 70));
--danger:light-dark(oklch(0.45 0.17 28),oklch(0.76 0.13 28));
--serif:"Iowan Old Style","Palatino Linotype",Palatino,"Book Antiqua",Charter,"Noto Serif",Georgia,serif;
--sans:system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans",sans-serif;
--gutter:clamp(1rem,0.5rem + 2.5vw,3rem);
--space:clamp(1.5rem,1rem + 2vw,3rem);
--radius:0.25rem;
scrollbar-gutter:stable;text-wrap:pretty;overflow-wrap:anywhere;font-synthesis:none;-webkit-text-size-adjust:100%}
body{margin:0;min-height:100svh;display:flex;flex-direction:column;background:var(--paper);color:var(--ink);font:1rem/1.55 var(--sans)}
h1,h2,h3{font-family:var(--serif);font-weight:600;line-height:1.2;text-wrap:balance;margin:0}
h1{font-size:clamp(1.6rem,1.2rem + 1.6vw,2.4rem)}
h2{font-size:clamp(1.25rem,1.1rem + 0.7vw,1.6rem)}
p,ul,ol,dl,dd,figure{margin:0}
img{display:block;max-width:100%;height:auto}
a{color:var(--accent-text);text-underline-offset:0.2em;touch-action:manipulation}
[aria-current=page]{font-weight:700;text-decoration-thickness:2px}
:focus-visible{outline:2px solid var(--accent-text);outline-offset:3px}
main:focus-visible{outline-offset:-2px}
.wrap{inline-size:min(100% - var(--gutter) * 2,76rem);margin-inline:auto}
.hidden-label{position:absolute;inline-size:1px;block-size:1px;overflow:clip;clip-path:inset(50%);white-space:nowrap}
.skip{position:absolute;inset-inline-start:var(--gutter);inset-block-start:-10rem;background:var(--surface);border:1px solid var(--accent-text);border-radius:var(--radius);padding:0.75rem 1rem;z-index:2}
.skip:focus{inset-block-start:0.5rem}

.site-header{border-block-end:1px solid var(--line);padding-block:0.75rem}
.site-header .wrap{display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem 2rem}
.brand{display:inline-flex;align-items:center;gap:0.6rem;min-block-size:44px;max-inline-size:100%;font:600 1.3rem/1.2 var(--serif);color:var(--ink);text-decoration:none}
.brand img{flex:none;max-block-size:44px;inline-size:auto}
.search{display:flex;flex-wrap:wrap;gap:0.5rem;flex:1 1 18rem;order:3}
.search input{flex:1 1 8rem}
.site-nav ul{display:flex;flex-wrap:wrap;gap:0 1rem;list-style:none;padding:0}
.site-nav a{justify-content:center}
.site-nav a,.link-list a,.crumbs a{display:inline-flex;align-items:center;min-block-size:44px;min-inline-size:44px;max-inline-size:100%}
@media (width >= 40rem){.site-nav{margin-inline-start:auto}}
@media (width >= 64rem){.search{order:0;max-inline-size:34rem}}

main{flex:1;padding-block:var(--space)}
.stack{display:flex;flex-direction:column;gap:var(--space)}
.flow{display:flex;flex-direction:column;gap:0.75rem}
.prose{max-inline-size:65ch}
.muted{color:var(--muted)}
.tap{display:inline-flex;align-items:center;min-block-size:44px;min-inline-size:44px;max-inline-size:100%}
.actions{display:flex;flex-wrap:wrap;gap:0.75rem}
.intro{display:flex;flex-wrap:wrap;align-items:baseline;gap:0.25rem 1rem}
.link-list{display:flex;flex-wrap:wrap;gap:0 1.25rem;list-style:none;padding:0}
.crumbs ol{display:flex;flex-wrap:wrap;align-items:center;gap:0 0.5rem;list-style:none;padding:0}
.crumbs li+li::before{content:"/";margin-inline-end:0.5rem;color:var(--muted)}

.books{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,clamp(8.5rem,7.5rem + 3vw,11rem)),1fr));gap:2rem clamp(0.75rem,0.25rem + 2vw,2rem);list-style:none;padding:0}
.book{position:relative;display:grid;grid-row:span 3;grid-template-rows:subgrid;row-gap:0.5rem;align-content:start}
.book h2,.book h3{font-size:1.05rem}
.book h2 a,.book h3 a{color:var(--ink);text-decoration:none;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:clip}
.book a::after{content:"";position:absolute;inset:0}
.book a:focus-visible{outline:2px solid transparent}
.book:has(a:focus-visible){outline:2px solid var(--accent-text);outline-offset:4px}
.book .byline{font-size:0.9rem;color:var(--muted);display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:clip}
.price{font-variant-numeric:tabular-nums;font-weight:600}
.price small,.availability{font-size:0.85rem;font-weight:400;color:var(--muted)}

.cover{aspect-ratio:2/3;inline-size:100%;display:grid;overflow:clip;border-radius:var(--radius);background:light-dark(oklch(0.93 0.012 80),oklch(0.27 0.01 60));box-shadow:0 1px 3px oklch(0 0 none / 0.18)}
.cover img{inline-size:100%;block-size:100%;object-fit:contain}
.placeholder{display:flex;flex-direction:column;justify-content:space-between;gap:0.5rem;padding:12% 10%;overflow:clip;font-family:var(--serif);text-align:center;border-block:6px double var(--field-line)}
.placeholder b{font-weight:600;line-height:1.2;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:5;overflow:clip}
.placeholder span{font-size:0.8rem;font-style:italic;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:clip}
.tone-1{background:light-dark(oklch(0.91 0.03 150),oklch(0.3 0.03 150))}
.tone-2{background:light-dark(oklch(0.91 0.03 40),oklch(0.3 0.035 40))}
.tone-3{background:light-dark(oklch(0.91 0.03 250),oklch(0.3 0.035 250))}

.product{display:flex;flex-wrap:wrap;align-items:flex-start;gap:var(--space)}
.product>.cover{flex:0 1 18rem;margin-inline:auto}
.product>.details{flex:999 1 20rem}
.product .subtitle{font:italic 1.2rem/1.35 var(--serif);color:var(--muted)}
.facts{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);gap:0.25rem 1.5rem}
.facts dt{color:var(--muted)}

input,select,button,.button{font:inherit;min-block-size:44px;border-radius:var(--radius)}
input,select{padding:0.5rem 0.75rem;border:1px solid var(--field-line);background:var(--surface);color:var(--ink);max-inline-size:100%}
::placeholder{color:var(--muted);opacity:1}
input[type=radio]{min-block-size:0;inline-size:1.25rem;block-size:1.25rem;accent-color:var(--accent-text);flex:none}
input[type=number]{inline-size:5.5rem}
input[aria-invalid=true],select[aria-invalid=true]{border:2px solid var(--danger)}
button,.button{display:inline-flex;align-items:center;justify-content:center;max-inline-size:100%;padding:0.5rem 1.25rem;border:1px solid var(--accent-text);background:var(--accent);color:var(--on-accent);font-weight:600;cursor:pointer;text-decoration:none;text-align:center;touch-action:manipulation}
button.secondary{background:transparent;color:var(--accent-text)}
button:active,.button:active{box-shadow:inset 0 0 0 2px var(--on-accent)}
button.secondary:active{box-shadow:inset 0 0 0 2px var(--accent-text)}
@media (hover:hover) and (pointer:fine){
a:hover{text-decoration-thickness:2px}
button:hover,.button:hover{text-decoration:underline;text-decoration-thickness:2px}
.book:hover h2 a,.book:hover h3 a{text-decoration:underline}}
.start{align-self:flex-start}

.notice{border-inline-start:4px solid var(--accent-text);background:var(--surface);padding:0.75rem 1rem}
.errors{display:flex;flex-direction:column;gap:0.75rem;border:2px solid var(--danger);border-radius:var(--radius);padding:1rem}
.errors ul{display:flex;flex-direction:column;gap:0.25rem;padding-inline-start:1.25rem}
.errors a,.error{color:var(--danger)}
.errors a{display:inline-flex;align-items:center;min-block-size:44px;max-inline-size:100%}
.error{font-weight:600}
.columns{display:flex;flex-wrap:wrap;align-items:flex-start;gap:var(--space)}
.columns>.primary{flex:999 1 24rem}
.columns>.aside{flex:1 1 18rem}
@media (width < 48rem){.summary-first>.aside{order:-1}}
.lines{list-style:none;padding:0}
.line{display:flex;flex-wrap:wrap;align-items:flex-end;gap:0.75rem 1rem;padding-block:1rem;border-block-end:1px solid var(--line)}
.line>.what{flex:1 1 14rem}
.line form{display:flex;flex-wrap:wrap;align-items:flex-end;gap:0.5rem}
.line .price{margin-inline-start:auto}
.aside .line{align-items:baseline}
.aside .line>.what{flex:1 1 10rem}
.field{display:flex;flex-direction:column;gap:0.25rem;max-inline-size:28rem}
.field input,.field select{inline-size:100%}
.field input[type=number]{inline-size:5.5rem}
fieldset{border:0;border-block-start:1px solid var(--line);padding:0.75rem 0 0;margin:0;display:flex;flex-direction:column;gap:0.75rem}
legend{font:600 1.2rem/1.3 var(--serif);padding:0;float:inline-start;inline-size:100%}
.choice{display:flex;align-items:center;gap:0.6rem;min-block-size:44px}
form:has(#pickup:checked) .address{display:none}
.totals{display:grid;grid-template-columns:minmax(0,1fr) auto;row-gap:0.4rem;font-variant-numeric:tabular-nums}
.totals dt{padding-inline-end:1rem}
.totals dd{text-align:end}
.totals .grand{font-weight:700;font-size:1.2rem;border-block-start:1px solid var(--line);padding-block-start:0.5rem}
.totals small{display:block;color:var(--muted)}
.amounts{display:flex;flex-wrap:wrap;gap:0.75rem;list-style:none;padding:0}
.events{list-style:none;padding:0;display:flex;flex-direction:column;gap:1.5rem}

.site-footer{border-block-start:1px solid var(--line);padding-block:var(--space);color:var(--muted);font-size:0.95rem}
.site-footer .wrap{display:flex;flex-wrap:wrap;gap:2rem 4rem}
.site-footer h2{font-size:1.1rem;color:var(--ink)}
.site-footer address{font-style:normal}
.site-footer address a{display:flex;align-items:center;min-block-size:44px}
.hours{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);gap:0 1.5rem;font-variant-numeric:tabular-nums}
`;

export async function contentHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
