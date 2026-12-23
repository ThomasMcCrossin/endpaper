// The page. The same script also runs as its own worker: there is only one file to load.
// File content reaches the document through textContent only.
import { TOO_LARGE, pastedBytes, tooLarge } from "./input.ts";
import { PAGE_SIZE, createHandler, type Line, type LinePage, type Problem, type ProblemPage, type Reply, type Request, type Summary } from "./session.ts";

declare const __SAMPLES__: { group: string; name: string; description: string; text: string }[];

interface WorkerScope {
  onmessage: ((event: MessageEvent<Request>) => void) | null;
  postMessage(reply: Reply): void;
}

if (typeof document === "undefined") {
  const scope = self as unknown as WorkerScope;
  const handle = createHandler();
  scope.onmessage = (event) => scope.postMessage(handle(event.data));
} else {
  start();
}

function start(): void {
  const source = document.getElementById("app-script")!.textContent!;
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const sample = $<HTMLSelectElement>("sample");
  const paste = $<HTMLTextAreaElement>("paste");
  const file = $<HTMLInputElement>("file");
  const status = $("status");
  const results = $("results");
  const lineList = $("lines");
  const problemList = $("problem-list");

  function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", content = ""): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content) node.textContent = content;
    return node;
  }

  // ---- The worker, or the same code on the page where a worker is not allowed.
  let worker: Worker | null = null;
  let workerAllowed = true;
  let workerAnswered = false;
  let inline = createHandler();
  let pending: Request | null = null;

  function newWorker(): Worker | null {
    if (!workerAllowed) return null;
    try {
      const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      const next = new Worker(url);
      next.onmessage = (event: MessageEvent<Reply>) => {
        workerAnswered = true;
        if (next === worker) receive(event.data);
      };
      next.onerror = () => {
        if (next !== worker) return;
        worker = null;
        // A worker that never answered cannot start here; one that did has given up on this file.
        if (workerAnswered) receive({ kind: "failed" });
        else {
          workerAllowed = false;
          if (pending) send(pending);
        }
      };
      return next;
    } catch {
      workerAllowed = false;
      return null;
    }
  }

  function send(request: Request): void {
    pending = request;
    if (request.kind === "open") {
      // Stops work on the file before.
      worker?.terminate();
      worker = newWorker();
      inline = createHandler();
    }
    if (worker) worker.postMessage(request);
    // Let the "Reading" message paint first.
    else {
      const mine = turn;
      setTimeout(() => { if (mine === turn) receive(inline(request)); }, 30);
    }
  }

  // ---- Opening a file.
  let name = "";
  let notes: string[] = [];
  let goTo: number | null = null;
  let turn = 0;

  function refuse(message: string): void {
    turn += 1;
    pending = null;
    worker?.terminate();
    worker = null;
    results.hidden = true;
    status.className = "";
    status.textContent = message;
  }

  function open(bytes: Uint8Array, from: string, said: string[] = []): void {
    turn += 1;
    name = from;
    notes = said;
    goTo = null;
    results.hidden = true;
    status.className = "";
    status.textContent = `Reading ${from}…`;
    send({ kind: "open", bytes });
  }

  async function openFile(chosen: File): Promise<void> {
    sample.value = "";
    if (tooLarge(chosen.size)) return refuse(TOO_LARGE);
    const mine = ++turn;
    try {
      const bytes = new Uint8Array(await chosen.arrayBuffer());
      // Something else may have been opened while this was being read.
      if (mine === turn) open(bytes, chosen.name);
    } catch {
      if (mine === turn) refuse("That file could not be read.");
    }
  }

  function receive(reply: Reply): void {
    pending = null;
    if (reply.kind === "failed") return refuse("Something went wrong while reading that file. It may be too large for this device.");
    if (reply.kind === "open") {
      showSummary(reply.summary);
      problemList.replaceChildren();
      showProblems(reply.problems);
      showLines(reply.lines);
      results.hidden = false;
      // The summary shows the same words, so this copy is for screen readers only.
      status.className = "sr";
      status.textContent = `${name}: ${reply.summary.verdict}.`;
    } else if (reply.kind === "lines") {
      showLines(reply.lines);
      if (goTo === null) {
        $("lines-title").focus();
        $("lines-title").scrollIntoView();
      } else if (document.getElementById(`line-${goTo}`)) {
        focusLine(goTo);
        goTo = null;
      }
      // Otherwise this is an earlier request's page, and the one with that line is still to come.
    } else {
      const shown = problemList.children.length;
      // A second click asked for the same page again.
      if (reply.problems.from !== shown) return;
      showProblems(reply.problems);
      (problemList.children[shown]?.querySelector("a") ?? null)?.focus();
    }
  }

  // ---- Showing it.
  function factList(facts: [string, string][]): HTMLDListElement {
    const list = el("dl", "facts");
    for (const [label, value] of facts) {
      const pair = el("div");
      pair.append(el("dt", "", label), el("dd", "", value));
      list.append(pair);
    }
    return list;
  }

  function mark(severity: "ok" | "error" | "warning", words: string): HTMLSpanElement {
    const node = el("span", `mark ${severity}`);
    const glyph = el("span", "glyph", severity === "ok" ? "✓" : severity === "error" ? "✕" : "!");
    glyph.setAttribute("aria-hidden", "true");
    node.append(glyph, el("span", "", words));
    return node;
  }

  function showSummary(summary: Summary): void {
    $("verdict").replaceChildren(mark(summary.sound ? "ok" : "error", summary.verdict));
    $("notes").replaceChildren(...notes.map((note) => el("p", "notice", note)));
    const documents = summary.documents.map((document) => {
      const box = el("div", "document");
      box.append(el("h3", "", document.title), factList(document.facts));
      return box;
    });
    if (summary.moreDocuments) documents.push(el("div", "document", `And ${summary.moreDocuments} more documents.`));
    $("documents").replaceChildren(...documents);
    $("about").replaceChildren(factList(summary.about));
    const preview = $("preview");
    preview.hidden = summary.preview === null;
    preview.textContent = summary.preview ?? "";
  }

  function problemBody(problem: Problem): (Node | string)[] {
    return [mark(problem.severity, problem.severity === "error" ? "Problem" : "Note"), el("span", "message", problem.message), el("code", "code", problem.code)];
  }

  function showProblems(page: ProblemPage): void {
    $("problems").hidden = page.total === 0;
    for (const problem of page.items) {
      const item = el("li", problem.severity);
      item.append(...problemBody(problem));
      if (problem.segment) {
        const link = el("a", "go", `Go to line ${problem.segment.index} (${problem.segment.id})`);
        link.href = `#line-${problem.segment.index}`;
        const index = problem.segment.index;
        link.addEventListener("click", (event) => {
          event.preventDefault();
          // While another page is loading, the lines on screen are about to be replaced.
          if (!pending && document.getElementById(`line-${index}`)) return focusLine(index);
          goTo = index;
          send({ kind: "lines", offset: Math.floor((index - 1) / PAGE_SIZE) * PAGE_SIZE });
        });
        item.append(link);
      } else item.append(el("span", "whole", "About the whole file or document"));
      problemList.append(item);
    }
    const shown = page.from + page.items.length;
    const more = $<HTMLButtonElement>("more-problems");
    more.hidden = shown >= page.total;
    more.textContent = `Show more (${shown} of ${page.total} shown)`;
    more.onclick = () => send({ kind: "problems", from: shown });
  }

  function focusLine(index: number): void {
    const line = document.getElementById(`line-${index}`);
    line?.focus({ preventScroll: true });
    line?.scrollIntoView();
  }

  function lineItem(line: Line): HTMLLIElement {
    const item = el("li", `line d${Math.min(line.depth, 3)}`);
    item.id = `line-${line.index}`;
    item.tabIndex = -1;
    if (line.problems.length) item.classList.add(line.problems.some((p) => p.severity === "error") ? "flag-error" : "flag-warning");

    const head = el("div", "line-head");
    head.append(el("span", "number", String(line.index)), el("code", "id", line.id), el("span", "label", line.label ?? ""));
    item.append(head, el("p", "sentence", line.sentence), el("pre", "raw", line.raw));

    if (line.problems.length) {
      const list = el("ul", "beside");
      for (const problem of line.problems) {
        const entry = el("li", problem.severity);
        entry.append(...problemBody(problem));
        list.append(entry);
      }
      if (line.moreProblems) list.append(el("li", "", `And ${line.moreProblems} more on this line.`));
      item.append(list);
    }

    const filled = line.elements.filter((element) => element.value.trim() !== "");
    if (filled.length) {
      const details = el("details");
      details.append(el("summary", "", "Elements"));
      details.addEventListener("toggle", () => {
        if (!details.open || details.children.length > 1) return;
        const list = el("ul", "elements");
        for (const element of filled) list.append(el("li", "", `${element.ref} = ${element.value}`));
        details.append(list);
      });
      item.append(details);
    }
    return item;
  }

  function showLines(page: LinePage): void {
    $("file-lines").hidden = page.total === 0;
    lineList.replaceChildren(...page.lines.map(lineItem));
    const last = page.offset + page.lines.length;
    for (const pager of document.querySelectorAll<HTMLElement>(".pager")) {
      pager.hidden = page.total <= PAGE_SIZE;
      const [previous, next] = pager.querySelectorAll("button");
      pager.querySelector("span")!.textContent = `Lines ${page.offset + 1} to ${last} of ${page.total}`;
      previous!.disabled = page.offset === 0;
      next!.disabled = last >= page.total;
      previous!.onclick = () => send({ kind: "lines", offset: Math.max(0, page.offset - PAGE_SIZE) });
      next!.onclick = () => send({ kind: "lines", offset: last });
    }
  }

  // ---- The three ways in.
  for (const group of new Set(__SAMPLES__.map((s) => s.group))) {
    const options = el("optgroup");
    options.label = group;
    __SAMPLES__.forEach((s, i) => {
      if (s.group === group) options.append(new Option(s.name, String(i)));
    });
    sample.append(options);
  }
  sample.addEventListener("change", () => {
    const chosen = sample.value ? __SAMPLES__[Number(sample.value)] : undefined;
    if (chosen) open(new TextEncoder().encode(chosen.text), chosen.name, [chosen.description]);
  });

  let hadCarriageReturns = false;
  paste.addEventListener("paste", (event) => {
    const clipboard = event.clipboardData?.getData("text/plain") ?? "";
    // Putting megabytes into the box would stall the page before anything is checked.
    if (tooLarge(clipboard.length)) {
      event.preventDefault();
      refuse(TOO_LARGE);
    } else {
      const replacesAll = paste.selectionStart === 0 && paste.selectionEnd === paste.value.length;
      hadCarriageReturns = (hadCarriageReturns && !replacesAll) || clipboard.includes("\r");
    }
  });
  paste.addEventListener("input", () => {
    if (!paste.value) hadCarriageReturns = false;
  });
  $("check").addEventListener("click", () => {
    if (!paste.value.trim()) return refuse("Paste the text of an EDI file into the box first.");
    const { bytes, notes: said } = pastedBytes(paste.value, hadCarriageReturns);
    if (tooLarge(bytes.length)) return refuse(TOO_LARGE);
    sample.value = "";
    open(bytes, "Pasted text", said);
  });

  file.addEventListener("change", () => {
    const chosen = file.files?.[0];
    // Cleared so that choosing the same file again reads it again.
    if (chosen) void openFile(chosen).then(() => { file.value = ""; });
  });

  // A file dropped anywhere is read here; the browser would otherwise leave the page to show it.
  const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
  addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    file.classList.add("over");
  });
  addEventListener("dragleave", (event) => {
    if (!event.relatedTarget) file.classList.remove("over");
  });
  addEventListener("drop", (event) => {
    file.classList.remove("over");
    if (!hasFiles(event)) return;
    event.preventDefault();
    const chosen = event.dataTransfer!.files[0];
    if (chosen) void openFile(chosen);
  });
}
