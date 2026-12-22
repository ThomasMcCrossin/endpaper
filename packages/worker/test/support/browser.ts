// A browser without script: follows links and redirects, keeps cookies, and can submit only the
// controls a page really renders. A form field the server expects but the page lacks fails a test.
import type { Deployment, Reply } from "./deployment.ts";

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const decode = (text: string) => text.replace(/&(amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity]!);
const attribute = (tag: string, name: string): string | null => {
  const found = new RegExp(`\\s${name}(?:="([^"]*)")?(?=[\\s>])`).exec(tag);
  return found ? decode(found[1] ?? "") : null;
};

interface Control { name: string; value: string; on: boolean; type: string }

function controls(form: string): Control[] {
  const out: Control[] = [];
  for (const [whole, tag] of form.matchAll(/<(input|select|textarea)\b[^>]*>(?:(?<=<select\b[^>]*>)[\s\S]*?<\/select>|(?<=<textarea\b[^>]*>)[\s\S]*?<\/textarea>)?/g)) {
    const open = whole.slice(0, whole.indexOf(">") + 1), name = attribute(open, "name");
    if (!name || attribute(open, "disabled") !== null) continue;
    if (tag === "textarea") {
      // As a browser does: the first newline is not part of the text, and lines are sent with CRLF.
      const text = whole.slice(open.length, -"</textarea>".length).replace(/^\n/, "");
      out.push({ name, type: "textarea", on: true, value: decode(text).replace(/\r?\n/g, "\r\n") });
    } else if (tag === "select") {
      const options = [...whole.matchAll(/<option\b[^>]*>/g)].map(([option]) => ({ value: attribute(option, "value") ?? "", selected: attribute(option, "selected") !== null }));
      out.push({ name, type: "select", on: true, value: (options.find((o) => o.selected) ?? options[0])?.value ?? "" });
    } else {
      const type = attribute(open, "type") ?? "text", ticks = type === "checkbox" || type === "radio";
      out.push({ name, type, value: attribute(open, "value") ?? (ticks ? "on" : ""), on: !ticks || attribute(open, "checked") !== null });
    }
  }
  return out;
}

export class Browser {
  html = "";
  status = 0;
  path = "";
  private readonly cookies = new Map<string, string>();
  constructor(private readonly app: Deployment, private readonly origin: string) {}

  private async request(path: string, init: RequestInit = {}): Promise<Reply> {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const reply = await this.app.fetch(this.origin + path, { ...init, headers: { ...init.headers, ...(cookie ? { cookie } : {}) } });
    for (const line of reply.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      if (/max-age=0/i.test(line)) this.cookies.delete(name!); else this.cookies.set(name!, value!);
    }
    if (reply.status === 303) return this.request(reply.headers.get("location")!);
    Object.assign(this, { html: reply.text, status: reply.status, path });
    return reply;
  }
  visit(path: string): Promise<Reply> { return this.request(path); }

  /** Submit the form on this page that posts to `target`. A list ticks exactly those checkboxes. `press` names a button by its label. */
  submit(target: string, values: Record<string, string | string[] | boolean> = {}, press?: string): Promise<Reply> {
    const form = [...this.html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)].map(([markup]) => markup)
      .find((markup) => attribute(markup.slice(0, markup.indexOf(">") + 1), "action") === target);
    if (!form) throw new Error(`No form posts to ${target} on ${this.path}`);
    const all = controls(form), body = new URLSearchParams();
    for (const [name, value] of Object.entries(values)) {
      const mine = all.filter((control) => control.name === name);
      if (!mine.length) throw new Error(`${target} has no ${name} control on ${this.path}`);
      for (const control of mine) {
        if (control.type === "checkbox") control.on = Array.isArray(value) ? value.includes(control.value) : value === true;
        else if (control.type === "radio") control.on = control.value === value;
        else control.value = String(value);
      }
      if (mine[0]!.type === "radio" && !mine.some((control) => control.on)) throw new Error(`${name} has no choice ${String(value)}`);
    }
    for (const control of all) if (control.on) body.append(control.name, control.value);
    if (press !== undefined) {
      const button = [...form.matchAll(/(<button\b[^>]*>)([^<]*)<\/button>/g)].find(([, , label]) => decode(label!) === press)?.[1];
      if (!button) throw new Error(`${target} has no ${press} button on ${this.path}`);
      const name = attribute(button, "name");
      if (name) body.append(name, attribute(button, "value") ?? "");
    }
    return this.request(target, { method: "POST", body: body.toString(), headers: { origin: this.origin, "content-type": "application/x-www-form-urlencoded" } });
  }

  async upload(target: string, filename: string, contents: string): Promise<Reply> {
    if (!this.html.includes(`action="${target}"`)) throw new Error(`No upload form on ${this.path}`);
    const edge = "----endpaper-test";
    const body = `--${edge}\r\ncontent-disposition: form-data; name="file"; filename="${filename}"\r\ncontent-type: application/octet-stream\r\n\r\n${contents}\r\n--${edge}--\r\n`;
    return this.request(target, { method: "POST", body, headers: { origin: this.origin, "content-type": `multipart/form-data; boundary=${edge}` } });
  }
  /** What a page says about one field. */
  errorFor(name: string): string | undefined {
    const id = `f-${name.replace(/[^A-Za-z0-9_-]/g, "-")}`;
    const found = new RegExp(`id="${id}-error">([^<]*)<`).exec(this.html)?.[1];
    return found === undefined ? undefined : decode(found);
  }
  valueOf(target: string, name: string): string | undefined {
    const form = [...this.html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)].map(([markup]) => markup).find((markup) => markup.includes(`action="${target}"`));
    return form && controls(form).find((control) => control.name === name && control.on)?.value;
  }
}
