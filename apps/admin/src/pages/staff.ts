import { html, url } from "../html.ts";
import { when } from "../format.ts";
import { type ApprovalsView, type ApprovalChange, type Permission, PERMISSIONS, ROLES, type Role, type StaffMember, type StaffWithKey, type TillsView } from "../models.ts";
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

const AREAS = Object.keys(AREA_NAMES) as (keyof typeof AREA_NAMES)[];
const blank = { values: {}, errors: {} };

const approvalSection = (approvals: ApprovalsView) => section("Approvals", [
  html`<p>When an area is switched on, someone who may not approve needs a second person: they pick that person's name on the till and type that person's PIN. Choose who may refund and approve on each person's page.</p>`,
  approvals.without_pin.length
    ? html`<p>No PIN yet: ${approvals.without_pin.join(", ")}. Until they have one they cannot approve. Approval can be switched on once one person who may approve has a PIN.</p>`
    : "",
  formBlock(blank, "/admin/approvals", [
    html`<fieldset><legend>Ask for approval for</legend>${AREAS.map((area) => checkbox(area, AREA_NAMES[area], approvals.settings[area]))}</fieldset>`,
    html`<button class="primary">Save approval settings</button>`,
  ]),
  ...changeList(approvals.changes),
]);

const pinForm = (id: string, label: string) => formBlock(blank, url`/admin/staff/${id}/pin`, [
  textField(blank, "pin", label, { type: "password", inputmode: "numeric", hint: "6 digits recommended; 4 to 8 are accepted.", required: true, idPrefix: id }),
  html`<button class="primary">Set PIN</button>`,
]);

const tillSection = (tills: TillsView) => section("Tills", [
  html`<p>A trusted till can sell and refund without anyone's sign-in key: staff tap their name on it. It can never open these office pages.</p>`,
  tills.tills.length
    ? table(
        "Trusted tills",
        [{ label: "Till" }, { label: "Trusted by" }, { label: "Since" }, { label: "Remove" }],
        tills.tills.map((till) => ({ cells: [till.name, till.created_by, when(till.created_at), action(url`/admin/tills/${till.id}/remove`, `Remove ${till.name}`, { tone: "danger" })] })),
      )
    : html`<p>No trusted tills yet.</p>`,
  html`<p>To set one up, sign in on the till computer itself and use the button below. You will be signed out of the office pages there.</p>`,
  formBlock(blank, "/admin/tills", [
    textField(blank, "name", "Name for this till", { required: true, idPrefix: "till" }),
    html`<button class="primary">Use this computer as a till</button>`,
  ]),
  formBlock(blank, "/admin/till-settings", [
    checkbox("pin_to_pick", "Ask for a PIN when the person at the till changes", tills.pin_to_pick),
    html`<button class="primary">Save till settings</button>`,
  ]),
]);

const ownerPinSection = (tills: TillsView) => section("Your PIN", [
  html`<p>${tills.has_pin.includes("owner") ? "You have a PIN. Setting a new one replaces it." : "You have no PIN yet. You need one to approve on a till."}</p>`,
  pinForm("owner", "Your new PIN"),
]);

const pinSection = (member: StaffMember, tills: TillsView) => section("Till PIN", [
  html`<p>${tills.has_pin.includes(member.id)
    ? "They have a PIN."
    : member.may_approve
      ? "No PIN yet, so they cannot approve. Set one here, or they can set their own while signed in."
      : "No PIN. They can choose one on the till when it asks."}</p>`,
  pinForm(member.id, "New PIN"),
  tills.has_pin.includes(member.id) ? html`<div class="actions">${action(url`/admin/staff/${member.id}/pin/reset`, "Reset PIN")}</div>` : "",
]);

/** For anyone signed in, so an approver can set a PIN without the owner. */
export function myPinPage(shell: Shell): string {
  return layout(shell, "Your PIN", [
    pageHead("Your PIN", "For the till. 6 digits recommended; 4 to 8 are accepted."),
    section("Set your PIN", formBlock(blank, "/admin/my-pin", [
      textField(blank, "pin", "New PIN", { type: "password", inputmode: "numeric", required: true }),
      html`<button class="primary">Set PIN</button>`,
    ])),
  ]);
}

const permissionSection = (member: StaffMember) => section("Approvals", member.role === "owner"
  ? html`<p>Owners may always refund and approve.</p>`
  : formBlock({ values: {}, errors: {} }, url`/admin/staff/${member.id}/permissions`, [
      html`<fieldset><legend>Permissions</legend>${PERMISSION_KEYS.map(
        (name) => checkbox(name, PERMISSION_LABELS[name], member[name], "true", html` id="${fieldId(name)}"`),
      )}</fieldset>`,
      html`<button class="primary">Save permissions</button>`,
    ]));

export function staffPage(shell: Shell, staff: StaffMember[], approvals: ApprovalsView, tills: TillsView, form: FormState): string {
  return layout(shell, "Staff", [
    pageHead("Staff", "Each person signs in with their own key, so records show who did what."),
    staff.length
      ? table(
          "Staff",
          [{ label: "Name" }, { label: "Email" }, { label: "Role" }, { label: "Status" }, { label: "Last sign-in" }, { label: "Till PIN" }, { label: "Manage" }],
          staff.map((m) => ({
            cells: [m.name, m.email, ROLE_NAMES[m.role], statusMark(m), when(m.last_sign_in_at),
              tills.has_pin.includes(m.id) ? action(url`/admin/staff/${m.id}/pin/reset`, `Reset PIN for ${m.name}`) : "None", html`<a class="staff-manage" href="${url`/admin/staff/${m.id}`}">Manage<span class="sr"> ${m.name}</span></a>`],
          })),
        )
      : emptyState("No staff yet.", "Add each person who works here below."),
    roleGuide(),
    tillSection(tills),
    approvalSection(approvals),
    ownerPinSection(tills),
    section("Add someone", formBlock(form, "/admin/staff", [...fields(form), html`<button class="primary">Add and make their key</button>`])),
  ]);
}

export function staffMemberPage(shell: Shell, member: StaffMember, tills: TillsView, form: FormState): string {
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
    member.active ? pinSection(member, tills) : "",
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
