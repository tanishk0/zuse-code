// Enables the isolated real-backend browser project consistently on Windows and Unix shells.
import { spawn } from "node:child_process";
const child = spawn(
  process.execPath,
  ["node_modules/@playwright/test/cli.js", "test"],
  {
    stdio: "inherit",
    windowsHide: true,
    env: { ...process.env, ZUSE_UI_LIVE: "1" },
  },
);
child.once("exit", (code) => {
  process.exitCode = code ?? 1;
});
child.once("error", () => {
  process.exitCode = 1;
});
