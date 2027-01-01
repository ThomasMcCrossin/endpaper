// What a trusted till is told about who can work it. The server serves it; the till screen draws it.

export interface TillPerson {
  readonly id: string;
  readonly name: string;
  readonly has_pin: boolean;
  readonly may_approve: boolean;
  /** Picking this name asks for the PIN, or for one to be chosen when there is none. */
  readonly needs_pin: boolean;
}

export interface TillNames {
  /** What the owner called this till. */
  readonly till: string;
  /** The picked person's id, or null when nobody is. */
  readonly picked: string | null;
  readonly people: readonly TillPerson[];
}
