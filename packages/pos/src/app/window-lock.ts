import { bootMessage } from "../till.ts";

export const TILL_WINDOW_LOCK = "endpaper-till-window";
export const OTHER_WINDOW_MESSAGE = "This till is open in another window. Use the other window.";
export const NO_LOCKS_MESSAGE = "The till cannot start here. This browser cannot keep it to one window.";

interface LockManagerLike {
  request<T>(
    name: string,
    options: { mode: "exclusive"; ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<T> | T,
  ): Promise<T>;
}

export interface TillWindowOptions {
  locks?: LockManagerLike | undefined;
  showMessage?: (message: string) => void;
  hideMessage?: () => void;
  onError?: (error: unknown) => void;
  /** Resolves when this window closes. Production never resolves it. */
  until?: Promise<void>;
}

function defaultShowMessage(message: string): void {
  const app = document.getElementById("app");
  if (app) app.hidden = true;
  const pinScreen = document.getElementById("pin-screen");
  if (pinScreen) pinScreen.hidden = true;
  const box = document.getElementById("window-lock");
  if (box) {
    box.textContent = message;
    box.hidden = false;
  }
}

function defaultHideMessage(): void {
  const box = document.getElementById("window-lock");
  if (box) {
    box.hidden = true;
    box.textContent = "";
  }
}

function defaultOnError(error: unknown): void {
  const app = document.getElementById("app");
  if (app) app.hidden = false;
  const status = document.getElementById("status");
  if (status) status.textContent = bootMessage(error);
}

/**
 * Takes the exclusive window lock before loading saved state, rendering, or sending requests.
 * A second window shows the notice and queues (never steals) so it starts once the first closes.
 */
export async function bootTill(run: () => Promise<void>, options: TillWindowOptions = {}): Promise<"started" | "no_locks"> {
  const locks = options.locks !== undefined
    ? options.locks
    : typeof navigator !== "undefined"
      ? (navigator.locks as LockManagerLike | undefined)
      : undefined;
  const showMessage = options.showMessage ?? defaultShowMessage;
  const hideMessage = options.hideMessage ?? defaultHideMessage;
  const onError = options.onError ?? defaultOnError;
  const until = options.until ?? new Promise<void>(() => {});

  if (!locks || typeof locks.request !== "function") {
    showMessage(NO_LOCKS_MESSAGE);
    return "no_locks";
  }

  const runAndHold = async () => {
    hideMessage();
    try {
      await run();
    } catch (error) {
      onError(error);
    }
    await until;
  };

  let gotIt = false;
  await locks.request(TILL_WINDOW_LOCK, { mode: "exclusive", ifAvailable: true }, async (lock) => {
    if (!lock) {
      showMessage(OTHER_WINDOW_MESSAGE);
      return;
    }
    gotIt = true;
    await runAndHold();
  });

  if (!gotIt) {
    await locks.request(TILL_WINDOW_LOCK, { mode: "exclusive" }, async () => {
      await runAndHold();
    });
  }

  return "started";
}
