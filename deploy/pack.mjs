// Build from a clean output directory. Never archive the checkout or a developer's .env.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const output = resolve("dist");
mkdirSync(output, { recursive: true });
const stage = mkdtempSync(resolve(output, "zuse-build-"));
const archive = resolve(output, "zuse-host.tar.gz");
const copy = (file) => {
  if (!/^[@\w.\/-]+$/.test(file)) throw Error("Unexpected path in release");
  const dest = resolve(stage, file);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(file, dest);
};
function include(dir, pattern) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.isFile() && pattern.test(item.name)) copy(dir + "/" + item.name);
  }
}
try {
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "deploy/tsconfig.json", "--outDir", resolve(stage, "dist")], { stdio: "inherit" });
  for (const path of ["package.json", "package-lock.json", "compose.yaml", "deploy/compose.yaml",
    "deploy/host.mjs", "deploy/zuse.service", "deploy/zuse@.service", "deploy/README.md",
    "web/dist/index.html", "examples/fixture/sum.mjs", "examples/fixture/sum.test.mjs"]) copy(path);
  include("migrations", /^\d+_[\w-]+\.sql$/);
  include("web/dist/assets", /^[\w.-]+-[\w-]{8}\.(js|css|woff2|svg)$/);
  // The sandbox Dockerfile already maintains a list of files needed at runtime.
  copy("docker/sandbox/.dockerignore");
  for (const line of readFileSync("docker/sandbox/.dockerignore", "utf8").split(/\r?\n/)) {
    if (/^!(Dockerfile|package(-lock)?\.json|\w+\.ts)$/.test(line)) copy("docker/sandbox/" + line.slice(1));
  }
  execFileSync("tar", ["-czf", archive, "-C", stage, "."]);
  const hash = createHash("sha256").update(readFileSync(archive)).digest("hex");
  writeFileSync(archive + ".sha256", hash + "  zuse-host.tar.gz\n");
  console.log("Private VM package:", archive, hash);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
