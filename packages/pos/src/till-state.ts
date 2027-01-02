// What a trusted till is told about itself. The server serves it; the till screen draws it.

export interface TillPerson {
  readonly id: string;
  readonly name: string;
  readonly may_approve: boolean;
}

/** Lets a till that has lost its connection check a PIN, for sales only. */
export interface OfflinePin {
  readonly staff_id: string;
  readonly name: string;
  readonly may_approve: boolean;
  /** PBKDF2-SHA256 of the PIN with this salt, as hex. */
  readonly salt: string;
  readonly hash: string;
}

export interface TillState {
  /** Stable id of this till device. */
  readonly till_id?: string;
  /** Change number of this till, bumped on every change that affects it. */
  readonly seq?: number;
  /** What the owner called this till. */
  readonly till: string;
  /** Off: the till sells with nobody signed in. */
  readonly pins: boolean;
  readonly pin_length: 4 | 6;
  /** The till locks itself after this many quiet minutes. */
  readonly lock_minutes: number;
  /** Who is signed in, or null while the till is locked or PINs are off. */
  readonly signed_in: TillPerson | null;
  readonly offline: readonly OfflinePin[];
  readonly iterations: number;
}
