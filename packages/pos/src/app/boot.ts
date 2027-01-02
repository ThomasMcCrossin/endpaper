import { bootMessage } from "../till.ts";
import { start } from "./main.ts";
import { bootTill } from "./window-lock.ts";

void bootTill(start, {
  onError(error: unknown) {
    const app = document.getElementById("app");
    if (app) app.hidden = false;
    document.getElementById("status")!.textContent = bootMessage(error);
  },
});
