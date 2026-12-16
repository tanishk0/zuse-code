import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export type ShellCommand = { cmd: string; tty?: boolean; persistent?: boolean; proxyEnv?: Record<string, string> };

// Both long-lived helpers speak bounded JSON lines. The first line identifies
// their root PID so ordinary shell cleanup can preserve just these trees.
export function startHelper(container: string, command?: ShellCommand) {
  const script = command === undefined ? "browser" : "shell";
  const child = spawn("docker", ["exec", "-i", container, "node", "/opt/zuse-tools/" + script + ".ts",
    ...(command ? ["--process-group"] : [])], { windowsHide: true });
  return connectHelper(child, command);
}

export async function connectHelper(child: ChildProcessWithoutNullStreams, command?: ShellCommand) {
  let diagnostic = "";
  child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-1200); });
  child.on("error", error => { diagnostic = error.message; });
  child.stdin.on("error", error => { diagnostic = error.message; });
  child.stdout.setEncoding("utf8");
  async function read() {
    let line = "";
    for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
      line += chunk;
      if (line.length > 512 * 1024) throw new Error("Sandbox helper output too large.");
      if (line.endsWith("\n")) return JSON.parse(line);
    }
    throw new Error("Sandbox helper stopped. " + diagnostic);
  }
  if (command !== undefined) child.stdin.write(JSON.stringify(command) + "\n");
  const id = await read();
  if (!Number.isSafeInteger(id) || id <= 1) throw new Error("Invalid helper PID.");
  return {
    id: id as number,
    close: () => { child.stdin.end(); },
    async request<T>(payload: object): Promise<T> {
      child.stdin.write(JSON.stringify(payload) + "\n");
      return read();
    },
  };
}
