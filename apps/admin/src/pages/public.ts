import { html } from "../html.ts";
import { documentFrame, formBlock, textField, type FormState } from "../ui.ts";

export function loginPage(data: { store_name: string; error?: string; next?: "till" }): string {
  const form: FormState = { values: {}, errors: {} };
  if (data.error) form.errors.key = data.error;
  return documentFrame(
    `Sign in · ${data.store_name}`,
    html`<main class="solo"><p class="store">${data.store_name}</p><h1>Sign in</h1>${formBlock(form, "/admin/login", [
      data.next ? html`<input type="hidden" name="next" value="${data.next}">` : "",
      textField(form, "key", "Sign-in key", { type: "password", autocomplete: "current-password", required: true, hint: "Staff: use the key the owner gave you." }),
      html`<button class="primary">Sign in</button>`,
    ])}</main>`,
  );
}

export function errorPage(data: { status: number; title: string; message: string; store_name: string }): string {
  return documentFrame(
    `${data.title} · ${data.store_name}`,
    html`<main class="solo"><p class="store">${data.store_name}</p><h1>${data.title}</h1><p>${data.message}</p><p class="muted"><span lang="en-CA">Error ${data.status}</span> · <span lang="fr-CA">Erreur ${data.status}</span></p><p><a href="/admin"><span lang="en-CA">Back to the start page</span> · <span lang="fr-CA">Retour à la page d’accueil</span></a></p></main>`,
  );
}

/** A published shop that cannot sell for now. In the language of the page asked for, and no way into the admin. */
export function shopClosedPage(storeName: string, lang: "en-CA" | "fr-CA"): string {
  return documentFrame(storeName, html`<main class="solo closed" lang="${lang}"><h1>${storeName}</h1>
<p>${lang === "fr-CA" ? "Notre boutique en ligne est fermée pour le moment. Venez nous voir en magasin." : "Our online store is closed while we check our sales tax settings. Please visit us in person."}</p></main>`);
}

// Shoppers see this and the store's language is not passed in, so it says both.
export function closedStorePage(storeName: string): string {
  return documentFrame(storeName, html`<main class="solo closed"><h1>${storeName}</h1>
<p lang="en-CA">Our online store is not open yet. Please visit us in person.</p>
<p lang="fr-CA">Notre boutique en ligne n’est pas encore ouverte. Venez nous voir en magasin.</p></main>`);
}
