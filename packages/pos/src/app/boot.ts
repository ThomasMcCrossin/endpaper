import { bootMessage } from "../till.ts";
import { start } from "./main.ts";

start().catch((error: unknown) => {
  const app = document.getElementById("app");
  if (app) app.hidden = false;
  document.getElementById("status")!.textContent = bootMessage(error);
});
