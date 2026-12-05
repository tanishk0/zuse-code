// Clones only canonical GitHub repositories in a temporary importer; authenticated Git runs before any checkout or repository code.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";

const gitOptions = ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "http.followRedirects=false",
  "-c", "credential.helper=", "-c", "core.hooksPath=/opt/zuse-tools/no-hooks", "-c", "core.autocrlf=false",
  "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "transfer.fsckObjects=true", "-c", "fetch.fsckObjects=true"];
async function git(args: string[], token?: string) {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: "/tmp", LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" };
  if (token) Object.assign(env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` });
  return new Promise<string>((accept, reject) => {
    const child = spawn("git", [...gitOptions, ...args], { cwd: "/workspace", env, shell: false, stdio: ["ignore", "pipe", "ignore"] });
    let output = "", tooLarge = false;
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); if (output.length > 4096) { tooLarge = true; child.kill("SIGKILL"); } });
    child.once("error", () => reject(new Error("Git import process failed.")));
    child.once("close", (code) => code === 0 && !tooLarge ? accept(output.trim()) : reject(new Error("Git import failed; check repository access, size and selected branch.")));
  });
}
try {
  let input = "";
  for await (const chunk of process.stdin) { input += chunk; if (input.length > 16384) throw new Error("Import request too large."); }
  const request = JSON.parse(input);
  if (!/^[0-9a-f]{40}$/.test(request.sha)) throw new Error("Invalid selected revision.");
  if (request.operation === "clone") {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(request.fullName) ||
        typeof request.branch !== "string" || request.branch.startsWith("-") || request.branch.length > 200 ||
        (request.token !== undefined && (typeof request.token !== "string" || /[\r\n]/.test(request.token)))) throw new Error("Invalid GitHub import selection.");
    await git(["check-ref-format", "--branch", request.branch]);
    await git(["clone", "--no-checkout", "--single-branch", "--depth=1", "--no-tags", "--branch", request.branch,
      "--", `https://github.com/${request.fullName}.git`, "."], request.token);
    if (await git(["rev-parse", "HEAD"]) !== request.sha) throw new Error("Selected branch moved; select its current revision and retry.");
    await git(["remote", "set-url", "--push", "origin", "disabled://approval-required"]);
  } else if (request.operation === "checkout") {
    // The host must disconnect networking before invoking this operation.
    const interfaces = await readFile("/proc/net/route", "utf8");
    if (interfaces.trim().split("\n").length > 1) throw new Error("Importer networking must be disconnected before checkout.");
    if (!/^zuse\/[0-9a-f-]{36}$/.test(request.taskBranch)) throw new Error("Invalid task branch.");
    await git(["checkout", "-b", request.taskBranch, request.sha]);
  } else throw new Error("Invalid import operation.");
  process.stdout.write("GitHub import stage completed.\n");
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : "GitHub import failed."); process.exitCode = 1;
}
