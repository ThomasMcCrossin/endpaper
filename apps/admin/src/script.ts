/** Optional extras only; every screen works without this file. Served from /admin/app.js. */
export const ADMIN_JS = `"use strict";
(() => {
  document.querySelector("[data-focus]")?.focus();

  const format = new Intl.DateTimeFormat("en-CA", { dateStyle: "medium", timeStyle: "short" });
  for (const time of document.querySelectorAll("time[data-local]")) {
    const at = new Date(time.getAttribute("datetime"));
    if (!Number.isNaN(at.getTime())) time.textContent = format.format(at);
  }

  for (const button of document.querySelectorAll("[data-copy]")) {
    if (!navigator.clipboard) continue;
    button.hidden = false;
    const status = document.createElement("span");
    status.className = "sr";
    status.setAttribute("role", "status");
    button.after(status);
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(document.getElementById(button.dataset.copy).textContent);
        button.textContent = "Copied";
        status.textContent = "Copied to clipboard.";
      } catch {
        status.textContent = "Could not copy text.";
      }
    });
  }

  const lines = document.querySelector("[data-lines]");
  if (lines && lines.lastElementChild) {
    const add = document.createElement("button");
    add.type = "button";
    add.textContent = "Add another line";
    add.addEventListener("click", () => {
      const n = lines.children.length;
      const row = lines.lastElementChild.cloneNode(true);
      for (const error of row.querySelectorAll(".field-error")) error.remove();
      for (const el of row.querySelectorAll("[name], [id], [for], [aria-describedby]")) {
        for (const attr of ["name", "id", "for", "aria-describedby"]) {
          const value = el.getAttribute(attr);
          if (!value) continue;
          const next = attr === "aria-describedby"
            ? value.split(/\\s+/).filter((id) => !id.endsWith("-error")).map((id) => id.replace(/lines([.-])\\d+/g, "lines$1" + n)).join(" ")
            : value.replace(/lines([.-])\\d+/g, "lines$1" + n);
          if (next) el.setAttribute(attr, next);
          else el.removeAttribute(attr);
        }
        if (el.tagName === "LABEL") el.textContent = el.textContent.replace(/line \\d+$/, "line " + (n + 1));
        if (el.tagName === "INPUT") el.value = "";
        if (el.tagName === "SELECT") el.selectedIndex = 0;
        el.removeAttribute("aria-invalid");
      }
      lines.append(row);
      row.querySelector("input").focus();
    });
    lines.after(add);
  }

  let dirty = false;
  for (const form of document.querySelectorAll("form[data-guard]")) {
    if (form.hasAttribute("data-unsaved")) dirty = true;
    form.addEventListener("input", () => { dirty = true; });
    form.addEventListener("submit", () => { dirty = false; });
  }
  addEventListener("beforeunload", (event) => {
    if (dirty) event.preventDefault();
  });
})();
`;
