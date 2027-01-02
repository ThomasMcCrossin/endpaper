// Request parsing and response helpers shared by the API and the admin pages.
import { Buffer } from "node:buffer";
import { errorPage } from "@endpaper/admin";
import { AppError } from "./errors.ts";

export const MAX_FORM_BYTES = 1_000_000;
/** A backup sent through the admin page: as large as the API takes, and the form around it. */
export const MAX_RESTORE_FORM_BYTES = 64_100_000;
export const MAX_UPLOAD_BYTES = 8_200_000; // one full-size interchange and its multipart wrapping

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "cache-control": "private, no-store",
};

export function secure(response: Response): Response {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) if (!response.headers.has(name)) response.headers.set(name, value);
  return response;
}
export const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json; charset=utf-8" } });
export const page = (body: string, status = 200): Response =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
export const seeOther = (location: string): Response => new Response(null, { status: 303, headers: { location } });
export const errorJson = (error: AppError): Response =>
  json({ error: { code: error.code, message: error.message, fields: error.fields } }, error.status);

// A shopper may be the one reading this, so it names nothing of the admin's. Both languages, as the closed page has,
// with the one the address asks for first. No colours of its own: the browser's are readable in light and dark.
const visitorPage = (path: string, status: number): string => {
  const prefix = /^\/(en|fr)(\/|$)/.exec(path)?.[1];
  const words = [
    { lang: "en-CA", heading: "Something went wrong", home: "Back to the shop",
      text: status === 500 ? "Something went wrong. Please try again in a few minutes." : "Please use the https address of this page." },
    { lang: "fr-CA", heading: "Une erreur s’est produite", home: "Retour à la boutique",
      text: status === 500 ? "Une erreur s’est produite. Veuillez réessayer dans quelques minutes." : "Veuillez utiliser l’adresse https de cette page." },
  ];
  if (prefix === "fr") words.reverse();
  const [first, second] = words as [(typeof words)[number], (typeof words)[number]];
  return `<!doctype html><html lang="${first.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${first.heading} · ${second.heading}</title></head><body><main>
<h1>${first.heading}</h1>
<p>${first.text}</p>
<p lang="${second.lang}">${second.text}</p>
<p><a href="${prefix ? `/${prefix}` : "/"}">${first.home}</a> · <a lang="${second.lang}" href="${prefix ? `/${prefix}` : "/"}">${second.home}</a></p></main></body></html>`;
};

/** An error from outside a route's own handling, in the shape whoever asked for this path reads: the till, the API or a person. */
export function errorResponse(path: string, error: AppError, storeName = "Endpaper"): Response {
  if (path.startsWith("/api/pos/")) return json({ error: error.code, message: error.message }, error.status);
  if (path.startsWith("/api/") || path.startsWith("/platform/")) return errorJson(error);
  if (path !== "/admin" && !path.startsWith("/admin/")) return page(visitorPage(path, error.status), error.status);
  return page(errorPage({ status: error.status, title: "That did not work", message: error.message, store_name: storeName }), error.status);
}
/** For a failure nobody expected. Its own text goes to the log only. */
export const unexpected = (): AppError => new AppError(500, "internal", "Something went wrong. Try again in a few minutes, and tell whoever hosts this store if it keeps happening.");

/** Read a body without trusting content-length, in the pieces it arrives in. */
export async function* readPieces(request: Request, limit: number): AsyncGenerator<Uint8Array> {
  if (!request.body) return;
  const tooLarge = () => new AppError(413, "too_large", `The request is larger than ${Math.floor(limit / 1_000_000) || 1} MB.`);
  if (Number(request.headers.get("content-length") ?? 0) > limit) throw tooLarge();
  const reader = request.body.getReader();
  let size = 0, done = false;
  const next = async (): Promise<Uint8Array | null> => {
    const read = await reader.read();
    done = read.done;
    size += read.value?.length ?? 0;
    return read.value ?? null;
  };
  try {
    for (let piece = await next(); piece; piece = await next()) {
      if (size > limit) throw tooLarge();
      yield piece;
    }
  } finally {
    // Someone still sending may never see why they were refused, so what is left is read and dropped.
    try {
      while (!done && size <= limit) await next();
      if (!done) await reader.cancel();
    } catch { /* they have gone */ }
  }
}

export async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of readPieces(request, limit)) chunks.push(chunk);
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}

export async function readJson(request: Request): Promise<unknown> {
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) throw new AppError(400, "not_json", "Send application/json.");
  const text = new TextDecoder().decode(await readBody(request, MAX_FORM_BYTES));
  try { return JSON.parse(text || "{}"); } catch { throw new AppError(400, "bad_json", "The body is not valid JSON."); }
}

export async function readForm(request: Request, limit = MAX_FORM_BYTES): Promise<FormData> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^(application\/x-www-form-urlencoded|multipart\/form-data)\b/i.test(type)) throw new AppError(400, "not_form", "Send a form.");
  const body = await readBody(request, limit);
  try { return await new Response(body, { headers: { "content-type": type } }).formData(); } catch { throw badForm(); }
}

const badForm = () => new AppError(400, "bad_form", "The form could not be read.");
const MAX_PART_HEADER_BYTES = 16_000;

export interface FormPart {
  name: string;
  /** Null for an ordinary field. Blank where no file was chosen. */
  filename: string | null;
  /** To be read before the next part is asked for. What is left of it then is skipped. */
  body: AsyncGenerator<Uint8Array>;
}

/** The parts of a multipart form as they arrive, for a file too large to hold as `readForm` does. */
export async function* formParts(request: Request, limit: number): AsyncGenerator<FormPart> {
  const found = /^multipart\/form-data\s*;(?:.*;)?\s*boundary=(?:"([^"]{1,200})"|([^\s;"]{1,200}))/i.exec(request.headers.get("content-type") ?? "");
  if (!found) throw new AppError(400, "not_form", "Send a form with the file in it.");
  const edge = Buffer.from(`\r\n--${found[1] ?? found[2]!}`);
  const source = readPieces(request, limit);
  let held = Buffer.from("\r\n"); // the first edge has no line before it
  const more = async (): Promise<void> => {
    const { value, done } = await source.next();
    if (done) throw badForm();
    held = Buffer.concat([held, value]);
  };
  let atEdge = false;
  /** Everything before the next edge, which is then dropped. */
  async function* untilEdge(): AsyncGenerator<Uint8Array> {
    while (!atEdge) {
      const at = held.indexOf(edge);
      atEdge = at >= 0;
      // The last bytes may be the start of an edge.
      const size = atEdge ? at : Math.max(0, held.length - edge.length + 1);
      const piece = held.subarray(0, size);
      held = held.subarray(atEdge ? at + edge.length : size);
      if (piece.length) yield piece;
      if (!atEdge) await more();
    }
  }
  const skip = async (pieces: AsyncGenerator<Uint8Array>): Promise<void> => { while (!(await pieces.next()).done); };
  try {
    for (;;) {
      await skip(untilEdge());
      while (held.length < 2) await more();
      if (held.subarray(0, 2).toString("latin1") === "--") break;
      let end: number;
      while ((end = held.indexOf("\r\n\r\n")) < 0) {
        if (held.length > MAX_PART_HEADER_BYTES) throw badForm();
        await more();
      }
      const about = /^content-disposition:\s*form-data\s*(;.*)$/im.exec(held.subarray(0, end).toString("utf8"))?.[1];
      const name = about && /;\s*name="([^"]*)"/i.exec(about)?.[1];
      if (name === undefined) throw badForm();
      held = held.subarray(end + 4);
      atEdge = false;
      yield { name, filename: /;\s*filename="([^"]*)"/i.exec(about!)?.[1] ?? null, body: untilEdge() };
    }
    await skip(source); // nothing that matters follows the last edge
  } finally {
    await source.return(undefined);
  }
}

export type FormTree = { [key: string]: FormTree | string | string[] };

/** Text fields as they were typed, for showing a rejected form again. Ticked groups are joined with commas. */
export function formValues(form: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of form.entries()) if (typeof value === "string") out[name] = out[name] ? `${out[name]},${value}` : value;
  return out;
}

/** `lines.0.qty=2` becomes `{lines: {0: {qty: "2"}}}`. Blank fields are left out; repeats become arrays. */
export function formTree(form: FormData): FormTree {
  const root = Object.create(null) as FormTree;
  for (const [name, value] of form.entries()) {
    if (typeof value !== "string" || value.trim() === "") continue;
    const path = name.split(".");
    if (path.length > 4 || path.some((part) => !/^[A-Za-z0-9_]{1,40}$/.test(part))) continue;
    let node = root;
    for (const part of path.slice(0, -1)) {
      const next = node[part];
      node = typeof next === "object" && !Array.isArray(next) ? next : (node[part] = Object.create(null) as FormTree);
    }
    const leaf = path[path.length - 1]!, before = node[leaf];
    node[leaf] = typeof before === "string" ? [before, value.trim()] : Array.isArray(before) ? [...before, value.trim()] : value.trim();
  }
  return root;
}
/** The numbered children of a repeated group in order, with the numbers they were submitted under. */
export function formRows(node: FormTree | string | string[] | undefined): { index: string; row: FormTree }[] {
  if (typeof node !== "object" || Array.isArray(node)) return [];
  return Object.keys(node).filter((key) => /^\d{1,4}$/.test(key)).sort((a, b) => Number(a) - Number(b))
    .flatMap((index) => { const row = node[index]; return typeof row === "object" && !Array.isArray(row) ? [{ index, row }] : []; });
}

export type Params = Record<string, string>;
/** Match `/orders/:id/edit`. Parameters are ids: letters, digits, `_` and `-` only. */
export function matchPath(pattern: string, path: string): Params | null {
  const want = pattern.split("/"), got = path.split("/");
  if (want.length !== got.length) return null;
  const params: Params = {};
  for (let i = 0; i < want.length; i += 1) {
    const part = want[i]!, value = got[i]!;
    if (part.startsWith(":")) {
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(value)) return null;
      params[part.slice(1)] = value;
    } else if (part !== value) return null;
  }
  return params;
}
