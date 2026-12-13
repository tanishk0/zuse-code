import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function testArchive(file: string, text: string, binary?: Buffer) {
  const root = dirname(file);
  writeFileSync(join(root, "note.txt"), text);
  if (binary) writeFileSync(join(root, "binary.dat"), binary);
  execFileSync("tar", ["-cf", file, "-C", root, "note.txt", ...(binary ? ["binary.dat"] : [])]);
}

export function readNote(file: string) {
  return execFileSync("tar", ["-xOf", file, "note.txt"], { encoding: "utf8" });
}
