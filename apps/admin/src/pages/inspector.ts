import { html, type SafeHtml } from "../html.ts";
import { byteSize } from "../format.ts";
import type { Finding, InspectorSegment, InspectorView } from "../models.ts";
import { mark } from "../ui.ts";

const ENVELOPE = new Set(["ISA", "IEA", "GS", "GE", "ST", "SE"]);

export const findingList = (findings: Finding[]): SafeHtml | "" =>
  findings.length
    ? html`<ul class="findings">${findings.map(
        (f) => html`<li class="${f.severity}">${mark(f.severity === "error" ? "bad" : "warn", f.severity === "error" ? "Error" : "Warning")}<span>${f.message} <code>${f.code}</code>${f.offset === null ? "" : html` <span class="muted">byte ${f.offset}</span>`}</span></li>`,
      )}</ul>`
    : "";

function segmentRow(s: InspectorSegment): SafeHtml {
  const worst = s.findings.some((f) => f.severity === "error") ? "bad" : s.findings.length ? "warn" : "";
  return html`<li id="seg-${s.index}" class="seg d${Math.max(0, Math.min(6, Math.trunc(s.depth)))}${ENVELOPE.has(s.id) ? " env-seg" : ""}${worst ? ` flag-${worst}` : ""}">
<span class="seg-at"><span class="sr">Segment </span>${s.index}<small>byte ${s.start}</small></span>
<div class="seg-body"><p class="seg-name"><code>${s.id}</code>${s.label ? html` <span>${s.label}</span>` : ""}</p>
<dl class="elements">${s.elements.map(
    (e) => html`<div class="${e.value === "" ? "blank" : ""}"><dt>${e.ref}</dt><dd>${e.value === "" ? html`<span class="sr">empty</span>` : e.value}</dd></div>`,
  )}</dl>${findingList(s.findings)}</div></li>`;
}

/** The page's segments, each joined with the separators of the envelope it came from. */
function rawSegments({ envelopes, segments }: InspectorView): string {
  // A page can start mid-file: an envelope begins at its ISA, two segments before its first transaction (ISA, GS, ST).
  const first = segments[0]?.index ?? 0;
  let envelope = [...envelopes].reverse().find((e) => {
    const st = e.groups.flatMap((g) => g.transactions)[0]?.first_segment;
    return st !== undefined && st - 2 <= first;
  }) ?? envelopes[0];
  if (!envelope) return "";
  return segments.map((s) => {
    // An ISA on the page says exactly where the next envelope starts.
    if (s.id === "ISA") envelope = envelopes.find((e) => e.isa13 === s.elements[12]?.value) ?? envelope;
    const { element, segment } = envelope!.delimiters;
    return [s.id, ...s.elements.map((e) => e.value)].join(element) + segment.replace(/[\r\n]+$/, "");
  }).join("\n");
}

/** A null view is a file nobody may take out yet. `offset` counts segments skipped, so segment number N starts the page at offset N - 1. */
export function inspector(view: InspectorView | null, basePath: string): SafeHtml {
  if (!view) return html`<p>Data was restored, so files for suppliers cannot be opened or downloaded until the owner releases the hold.</p>`;
  const shown = new Set(view.segments.map((s) => s.index));
  const jump = (first: number) => (shown.has(first) ? `#seg-${first}` : `${basePath}?offset=${Math.max(0, first - 1)}#seg-${first}`);
  // Going back by what is shown can overlap on a short last page but never skips a segment.
  const size = view.next_offset === null ? view.segments.length : view.next_offset - view.offset;
  const previous = view.offset > 0 ? Math.max(0, view.offset - Math.max(1, size)) : null;
  const separators = [...new Map(view.envelopes.map((e) => [JSON.stringify(e.delimiters), e.delimiters])).values()];
  const rawText = rawSegments(view);

  const paging = (label: string) => (view.offset > 0 || view.next_offset !== null
    ? html`<nav class="pager" aria-label="${label}">${previous === null ? "" : html`<a href="${basePath}?offset=0#wire">First</a><a href="${basePath}?offset=${previous}#wire">Previous</a>`}
<span>Segments ${view.segments[0]?.index ?? 0} to ${view.segments.at(-1)?.index ?? 0} of ${view.segment_total}</span>
${view.next_offset === null ? "" : html`<a href="${basePath}?offset=${view.next_offset}#wire">Next</a>`}</nav>`
    : "");

  return html`<div class="inspector">
<p class="muted">${view.ok ? mark("ok", "Readable X12") : mark("bad", "Framing error")} ${byteSize(view.byte_length)}, ${view.segment_total} segments${separators.map(
    (d, i) => html`${i ? "; also" : ". Separators:"} element <code>${d.element}</code> component <code>${d.component}</code> segment <code>${JSON.stringify(d.segment).slice(1, -1)}</code>`,
  )}</p>
${findingList(view.file_findings)}
${view.raw_preview === null ? "" : html`<h3>Start of the file, as text</h3><pre class="raw" tabindex="0">${view.raw_preview}</pre>`}
${view.envelopes.length ? html`<ul class="tree" aria-label="Envelopes">${view.envelopes.map(
    (env) => html`<li><p><code>ISA ${env.isa13}</code> ${env.sender.trim()} to ${env.receiver.trim()} <span class="muted">${env.created}, ${env.usage === "P" ? "live" : env.usage === "T" ? "test" : env.usage}</span></p>
<ul>${env.groups.map(
      (g) => html`<li><p><code>GS ${g.gs06}</code> ${g.gs01} <span class="muted">version ${g.gs08}</span></p>
<ul>${g.transactions.map(
        (t) => html`<li><a href="${jump(t.first_segment)}"><code>ST ${t.st02}</code> ${t.st01}</a> <span class="muted">${t.segment_count} segments</span> ${t.ok ? mark("ok", "OK") : mark("bad", "Has errors")}</li>`,
      )}</ul></li>`,
    )}</ul></li>`,
  )}</ul>` : ""}
${view.segments.length ? html`${paging("Segment pages (top)")}<ol class="segments">${view.segments.map(segmentRow)}</ol>${paging("Segment pages (bottom)")}` : ""}
${rawText ? html`<details class="rawbox"><summary>These segments as raw text</summary><pre class="raw" id="raw-text" tabindex="0">${rawText}</pre><p><button type="button" data-copy="raw-text" hidden>Copy text</button></p></details>` : ""}
</div>`;
}
