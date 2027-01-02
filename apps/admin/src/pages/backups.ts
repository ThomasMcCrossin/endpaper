import { html, raw, url, type SafeHtml } from "../html.ts";
import { byteSize, when } from "../format.ts";
import type { BackupStatus, SendHold, StoredBackup } from "../models.ts";
import { emptyState, facts, formBlock, layout, linkButton, mark, pageHead, section, table, textField, type FormState, type Shell } from "../ui.ts";

function scheduledCopies(status: BackupStatus): SafeHtml {
  if (!status.scheduled) {
    return html`<p>${mark("warn", "Not configured")} This installation keeps no automatic copies, so download a backup regularly and keep it somewhere safe.</p>${facts([
      ["Where copies go", "Not configured"],
      ["Last good copy", when(status.last_at, "None yet")],
      ["Size of last copy", status.last_size_bytes !== null ? byteSize(status.last_size_bytes) : "None yet"],
    ])}`;
  }
  return html`${status.last_error ? html`<p>${mark("bad", "Last copy failed")} ${status.last_error}</p>` : ""}${facts([
    ["Where copies go", status.destination ?? "Configured"],
    ["Last good copy", when(status.last_at, "None yet")],
    ["Size of last copy", status.last_size_bytes !== null ? byteSize(status.last_size_bytes) : "None yet"],
    ["Next copy", when(status.next_at, "None planned")],
    ["SHA-256 of last copy", status.last_sha256 ? html`<code class="hash">${status.last_sha256}</code>` : "None yet"],
  ])}`;
}

function storedCopiesSection(
  copies: StoredBackup[],
  store_name: string,
  form: FormState,
  list_error?: string | null,
): SafeHtml {
  if (list_error) return html`<p>${mark("bad", "Could not list stored copies")} ${list_error}</p>`;
  if (!copies.length) return emptyState("No stored copies yet.", "The first automatic copy is saved once the store changes.");
  return table(
    "Stored copies",
    [{ label: "When" }, { label: "Size" }, { label: "SHA-256" }, { label: "Actions" }],
    copies.map((copy, index) => {
      const active = form.values.copy_id === copy.id;
      const copyForm: FormState = active ? form : { values: {}, errors: {} };
      const idPrefix = `copy-${index}`;
      return {
        cells: [
          when(copy.created_at),
          byteSize(copy.byte_length),
          copy.sha256 ? html`<code class="hash">${copy.sha256.slice(0, 12)}</code>` : html`<span class="muted">Unknown</span>`,
          html`<div class="actions">${linkButton(url`/api/admin/backup/copies/${copy.id}`, "Download")}</div>
<details${active ? html` open` : ""}><summary>Restore this copy</summary>
<div class="real"><p><strong>Restoring replaces everything in the store.</strong> Sending to suppliers stops until the owner releases it on the overview.</p>${formBlock(copyForm, url`/admin/backups/copies/${copy.id}/restore`, [
            textField(copyForm, "confirm", "Store name", { hint: `Type ${store_name} exactly to confirm.`, required: true, idPrefix }),
            html`<button class="danger">Replace everything with this copy</button>`,
          ], { idPrefix })}</div></details>`,
        ],
      };
    }),
  );
}

export function backupsPage(
  shell: Shell,
  data: {
    status: BackupStatus;
    copies?: StoredBackup[];
    list_error?: string | null;
    store_name: string;
    hold: SendHold | null;
    form: FormState;
  },
): string {
  const { status, copies, list_error, store_name, hold, form } = data;
  const uploadForm: FormState = form.values.copy_id ? { values: {}, errors: {} } : form;
  const showStored = copies !== undefined || Boolean(list_error);
  return layout(shell, "Backups", [
    pageHead("Backups", "Keep a copy of your store's records, or put one back."),
    hold?.reason === "restore"
      ? html`<div class="hold"><p>${mark("bad", "Sending is stopped")} Your data was restored from a backup. ${when(hold.since)}</p><p><a href="/admin/edi">Release it on the overview</a></p></div>`
      : "",
    section("Download a backup", html`<p>${linkButton("/api/admin/backup/export", "Download backup", true)}</p>
<p>The file leaves out supplier passwords and API keys, and sign-in keys. It still holds your store's records, so keep it private. It is compressed, and restores as it is, without being unpacked.</p>`),
    section("Scheduled copies", scheduledCopies(status)),
    showStored ? section("Stored copies", storedCopiesSection(copies ?? [], store_name, form, list_error)) : "",
    section(
      "Restore from a backup",
      html`<div class="real"><p><strong>Restoring replaces everything in the store.</strong> Anything added since the backup was made is lost, so download a backup first.</p>
<p>Sending to suppliers stops until the owner releases it on the overview. Files can be up to 64 MB, and older backups ending in .json work too.</p>${formBlock(uploadForm, "/admin/backups/restore", [
        html`<div class="field"><label for="f-file">Backup file</label><input id="f-file" name="file" type="file" required${uploadForm.errors.file ? raw(' aria-invalid="true" aria-describedby="f-file-error"') : ""}>${uploadForm.errors.file ? html`<p class="field-error" id="f-file-error">${uploadForm.errors.file}</p>` : ""}</div>`,
        textField(uploadForm, "confirm", "Store name", { hint: `Type ${store_name} exactly to confirm.`, required: true }),
        html`<button class="danger">Replace everything with this backup</button>`,
      ], { multipart: true })}</div>`,
    ),
  ]);
}
