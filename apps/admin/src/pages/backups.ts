import { html } from "../html.ts";
import { when } from "../format.ts";
import type { BackupStatus, SendHold } from "../models.ts";
import { facts, formBlock, layout, linkButton, mark, pageHead, section, textField, type FormState, type Shell } from "../ui.ts";

function scheduledCopies(status: BackupStatus) {
  if (!status.scheduled) return html`<p>This installation keeps no scheduled copies, so download a backup regularly and keep it somewhere safe.</p>`;
  return html`${status.last_error ? html`<p>${mark("bad", "Last copy failed")} ${status.last_error}</p>` : ""}${facts([
    ["Last copy", when(status.last_at, "None yet")],
    ["Next copy", when(status.next_at, "None planned")],
    ["SHA-256 of last copy", status.last_sha256 ? html`<code class="hash">${status.last_sha256}</code>` : "None yet"],
  ])}`;
}

export function backupsPage(shell: Shell, data: { status: BackupStatus; store_name: string; hold: SendHold | null; form: FormState }): string {
  const { status, store_name, hold, form } = data;
  return layout(shell, "Backups", [
    pageHead("Backups", "Keep a copy of your store's records, or put one back."),
    hold?.reason === "restore"
      ? html`<div class="hold"><p>${mark("bad", "Sending is stopped")} Your data was restored from a backup. ${when(hold.since)}</p><p><a href="/admin/edi">Release it on the overview</a></p></div>`
      : "",
    section("Download a backup", html`<p>${linkButton("/api/admin/backup/export", "Download backup", true)}</p>
<p>The file leaves out supplier passwords and API keys, and sign-in keys. It still holds your store's records, so keep it private.</p>`),
    section("Scheduled copies", scheduledCopies(status)),
    section(
      "Restore from a backup",
      html`<div class="real"><p><strong>Restoring replaces everything in the store.</strong> Anything added since the backup was made is lost, so download a backup first.</p>
<p>Sending to suppliers stops until the owner releases it on the overview. Restores through this page take files up to 20 MB.</p>${formBlock(form, "/admin/backups/restore", [
        html`<div class="field"><label for="f-file">Backup file</label><input id="f-file" name="file" type="file" required>${form.errors.file ? html`<p class="field-error">${form.errors.file}</p>` : ""}</div>`,
        textField(form, "confirm", "Store name", { hint: `Type ${store_name} exactly to confirm.`, required: true }),
        html`<button class="danger">Replace everything with this backup</button>`,
      ], { multipart: true })}</div>`,
    ),
  ]);
}
