import { html, url } from "../html.ts";
import { when } from "../format.ts";
import { type ApprovalChange, type Permission, PERMISSIONS, ROLES, type Role, type StaffMember, type StaffWithKey } from "../models.ts";
import {
  action, checkbox, emptyState, facts, fieldId, formBlock, layout, linkButton, mark, pageHead, section, selectField, table, textField, type FormState, type Shell,
} from "../ui.ts";

const ROLE_NAMES: Record<Role, string> = { owner: "Owner", manager: "Manager", associate: "Associate" };
const ROLE_CAN: Record<Role, string> = {
  associate: "Write draft orders, count deliveries, use the till and hand over online orders.",
  manager: "Everything an associate does, plus send orders, deal with held files and settle tax classes.",
  owner: "Everything a manager does, plus manage staff, suppliers, store setup, imports and backups.",
};
// Least powerful first, so the choice already made on the add form is the safest one.
const RISING = [...ROLES].reverse();

const statusMark = (member: StaffMember) => (member.active ? mark("ok", "Active") : mark("off", "Deactivated"));
const roleGuide = () => section("What each role may do", facts(RISING.map((role): [string, string] => [ROLE_NAMES[role], ROLE_CAN[role]])));

const fields = (form: FormState, member?: StaffMember) => [
  textField(form, "name", "Name", { value: member?.name ?? "", required: true }),
  textField(form, "email", "Email", { value: member?.email ?? "", type: "email", required: true }),
  selectField(form, "role", "Role", RISING.map((role): [string, string] => [role, ROLE_NAMES[role]]), { value: member?.role ?? "associate" }),
];

const AREA_NAMES = { refunds: "Refunds", stored_value: "Gift cards and store credit", drawer: "Cash drawer" } as const;
const PERMISSION_LABELS: Record<Permission, string> = { may_refund: "May refund", may_approve: "May approve, and is never asked for approval" };
const PERMISSION_KEYS = Object.keys(PERMISSIONS) as Permission[];
const NAMES: Record<string, string> = { ...AREA_NAMES, may_refund: "May refund", may_approve: "May approve" };

const changeList = (changes: ApprovalChange[]) => [
  html`<h3>Recent approval changes</h3>`,
  changes.length
    ? table(
        "Recent approval changes",
        [{ label: "When" }, { label: "Who" }, { label: "What" }, { label: "Change" }],
        changes.map((c) => ({
          cells: [when(c.at), c.actor_name, c.subject_name ? `${NAMES[c.what] ?? c.what}: ${c.subject_name}` : `Approval: ${NAMES[c.what] ?? c.what}`,
            c.subject_name ? (c.new_value ? "No to yes" : "Yes to no") : c.new_value ? "Off to on" : "On to off"],
        })),
      )
    : html`<p>No changes yet.</p>`,
];

const approvalSection = (changes: ApprovalChange[]) => section("Approvals", [
  html`<p>Asking for approval is off in every area, so each action goes straight through. Choose who may refund and approve on each person's page.</p>`,
  facts(Object.values(AREA_NAMES).map((name): [string, string] => [name, "Off. Not available yet."])),
  ...changeList(changes),
]);

const permissionSection = (member: StaffMember) => section("Approvals", member.role === "owner"
  ? html`<p>Owners may always refund and approve.</p>`
  : formBlock({ values: {}, errors: {} }, url`/admin/staff/${member.id}/permissions`, [
      html`<fieldset><legend>Permissions</legend>${PERMISSION_KEYS.map(
        (name) => checkbox(name, PERMISSION_LABELS[name], member[name], "true", html` id="${fieldId(name)}"`),
      )}</fieldset>`,
      html`<button class="primary">Save permissions</button>`,
    ]));

export function staffPage(shell: Shell, staff: StaffMember[], changes: ApprovalChange[], form: FormState): string {
  return layout(shell, "Staff", [
    pageHead("Staff", "Each person signs in with their own key, so records show who did what."),
    staff.length
      ? table(
          "Staff",
          [{ label: "Name" }, { label: "Email" }, { label: "Role" }, { label: "Status" }, { label: "Last sign-in" }, { label: "Manage" }],
          staff.map((m) => ({
            cells: [m.name, m.email, ROLE_NAMES[m.role], statusMark(m), when(m.last_sign_in_at), html`<a class="staff-manage" href="${url`/admin/staff/${m.id}`}">Manage<span class="sr"> ${m.name}</span></a>`],
          })),
        )
      : emptyState("No staff yet.", "Add each person who works here below."),
    roleGuide(),
    approvalSection(changes),
    section("Add someone", formBlock(form, "/admin/staff", [...fields(form), html`<button class="primary">Add and make their key</button>`])),
  ]);
}

export function staffMemberPage(shell: Shell, member: StaffMember, form: FormState): string {
  const base = url`/admin/staff/${member.id}`;
  return layout(shell, member.name, [
    pageHead(member.name, statusMark(member), linkButton("/admin/staff", "All staff")),
    facts([["Last sign-in", when(member.last_sign_in_at)], ["Added", when(member.created_at)]]),
    section("Details", formBlock(form, base, [...fields(form, member), html`<button class="primary">Save changes</button>`])),
    member.active
      ? section("Sign-in", [
          html`<p>A new key stops the old one at once. Use this if the key is lost or someone else may have seen it.</p><div class="actions">${action(`${base}/reset-key`, "Make a new key")}</div>`,
          html`<p>Deactivating stops them signing in. Records keep their name.</p><div class="actions">${action(`${base}/deactivate`, "Deactivate", { tone: "danger" })}</div>`,
        ])
      : section("Sign-in", html`<p>They cannot sign in. Reactivating does not bring back the old key: they need a new one.</p><div class="actions">${action(`${base}/activate`, "Reactivate")}</div>`),
    permissionSection(member),
    roleGuide(),
  ]);
}

export function staffKeyPage(shell: Shell, made: StaffWithKey): string {
  return layout(shell, `Sign-in key for ${made.staff.name}`, [
    pageHead(`Sign-in key for ${made.staff.name}`, made.staff.email),
    html`<div class="status-block"><p><code class="hash">${made.sign_in_key}</code></p>
<p><strong>Copy it now. It is not shown again.</strong></p>
<p>Give it to ${made.staff.name} in person or by another private way, and ask them to keep it to themselves. They sign in at <code>/admin/login</code>. If it gets lost, make a new one.</p></div>`,
    html`<p>${linkButton("/admin/staff", "Back to staff", true)}</p>`,
  ]);
}
