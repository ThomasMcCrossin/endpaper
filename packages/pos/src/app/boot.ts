import { bootMessage } from "../till.ts";
import { start } from "./main.ts";

start().catch((error: unknown) => {
  document.getElementById("status")!.textContent = bootMessage(error);
});
