/** Markup that is already safe to put on a page. Only `html` and `raw` make one, so data parsed from
 * elsewhere (which can never be an instance) is always escaped. */
export class SafeHtml {
  readonly #markup: string;
  constructor(markup: string) {
    this.#markup = markup;
  }
  toString(): string {
    return this.#markup;
  }
}

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" };

export const escapeHtml = (text: string): string => text.replace(/[&<>"'`]/g, (c) => ENTITIES[c]!);

/** Only for markup written in this package. Never pass anything a supplier or user typed. */
export const raw = (markup: string): SafeHtml => new SafeHtml(markup);

export type Child = SafeHtml | string | number | boolean | null | undefined | readonly Child[];

function render(value: Child): string {
  if (value instanceof SafeHtml) return value.toString();
  if (Array.isArray(value)) return value.map(render).join("");
  if (value === null || value === undefined || typeof value === "boolean") return "";
  return escapeHtml(String(value));
}

/** Attribute values must be quoted in the template; escaping relies on it. */
export function html(strings: TemplateStringsArray, ...values: Child[]): SafeHtml {
  let out = strings[0]!;
  for (let i = 0; i < values.length; i += 1) out += render(values[i]) + strings[i + 1]!;
  return new SafeHtml(out);
}

/** An admin URL whose variable parts cannot change its shape. */
export function url(parts: TemplateStringsArray, ...values: (string | number)[]): string {
  let out = parts[0]!;
  for (let i = 0; i < values.length; i += 1) out += encodeURIComponent(String(values[i])) + parts[i + 1]!;
  return out;
}
