import { html } from "../html.ts";
import { documentFrame, formBlock, textField, type FormState } from "../ui.ts";

export function loginPage(data: { store_name: string; error?: string; next?: "till" }): string {
  const form: FormState = { values: {}, errors: {} };
  if (data.error) form.errors.key = data.error;
  return documentFrame(
    `Sign in · ${data.store_name}`,
    html`<main class="solo"><p class="store">${data.store_name}</p><h1>Sign in</h1>${formBlock(form, "/admin/login", [
      data.next ? html`<input type="hidden" name="next" value="${data.next}">` : "",
      textField(form, "key", "Admin key", { type: "password", autocomplete: "current-password", required: true }),
      html`<button class="primary">Sign in</button>`,
    ])}</main>`,
  );
}

export function errorPage(data: { status: number; title: string; message: string; store_name: string }): string {
  return documentFrame(
    `${data.title} · ${data.store_name}`,
    html`<main class="solo"><p class="store">${data.store_name}</p><h1>${data.title}</h1><p>${data.message}</p><p class="muted">Error ${data.status}</p><p><a href="/admin/edi">Back to the overview</a></p></main>`,
  );
}

export function closedStorePage(storeName: string): string {
  return documentFrame(storeName, html`<main class="solo closed"><h1>${storeName}</h1><p>Our online store is not open yet. Please visit us in person.</p></main>`);
}
