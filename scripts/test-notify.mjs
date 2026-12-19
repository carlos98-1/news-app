// Sends one test alert on every channel available (see notify.mjs).
import { sendTest } from "./notify.mjs";

await sendTest();
console.log("test notification sent");
