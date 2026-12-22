import { start } from "./main.ts";

start().catch(() => {
  document.getElementById("status")!.textContent =
    "The till could not open its storage on this device. Do not take sales here.";
});
