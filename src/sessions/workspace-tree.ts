import { createReadStream } from "node:fs";
import { archiveBytes } from "../../docker/sandbox/limits.js";
import { stat } from "node:fs/promises";
import type { Readable } from "node:stream";

// Docker produces uncompressed GNU TAR. Preserve its headers verbatim, but
// give Git the actual file bytes so a change never rewrites unrelated blobs.
export type RecordLayout = { header: string; path?: string; size?: number };

function reader(stream: Readable) {
  const chunks = stream[Symbol.asyncIterator]();
  let buffer: Buffer = Buffer.alloc(0);
  return async (length: number) => {
    const parts: Buffer[] = [];
    while (length > 0) {
      if (!buffer.length) {
        const chunk = await chunks.next();
        if (chunk.done) throw new Error("Truncated checkpoint stream.");
        buffer = chunk.value;
      }
      const part = buffer.subarray(0, length);
      parts.push(part);
      buffer = buffer.subarray(part.length);
      length -= part.length;
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  };
}

export async function* importTree(file: string, id: string, base?: string) {
  const bytes = (await stat(file)).size;
  let offset = 0;
  const input = createReadStream(file);
  const read = reader(input);
  const layout: RecordLayout[] = [];
  let longName: string | undefined;
  yield `commit refs/heads/snapshot\ncommitter Zuse <checkpoint@localhost> 1 +0000\ndata ${id.length}\n${id}\n`;
  if (base) yield `from ${base}\n`;
  yield "deleteall\n";
  try {
    while (true) {
      const header = await read(512);
      if (!header[0]) {
        layout.push({ header: Buffer.alloc(bytes - offset).toString("base64") });
        break;
      }
      const size = parseInt(header.toString("ascii", 124, 136), 8);
      if (!Number.isSafeInteger(size) || size < 0 || size > archiveBytes) throw new Error("Invalid TAR entry size.");
      offset += 512 + Math.ceil(size / 512) * 512;
      if (offset > bytes) throw new Error("Truncated workspace archive.");
      const type = header[156];
      if (type !== 48 && type !== 0) {
        const body = await read(Math.ceil(size / 512) * 512);
        if (type === 76) longName = body.toString("binary", 0, size - 1);
        else if (type !== 75) longName = undefined;
        layout.push({ header: Buffer.concat([header, body]).toString("base64") });
        continue;
      }
      const name = longName ?? header.toString("binary", 0, 100).split("\0")[0]!;
      longName = undefined;
      // Escape arbitrary filename bytes, including control characters and .git.
      const path = "files/" + name.replace(/^\.\//, "").split("/").map(part => {
        if (!part || part === "." || part === "..") throw new Error("Invalid workspace path.");
        return part.replace(/[^A-Za-z0-9_.-]|^\./g, c => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"));
      }).join("/");
      const executable = parseInt(header.toString("ascii", 100, 108), 8) & 0o111;
      yield `M ${executable ? "100755" : "100644"} inline ${path}\ndata ${size}\n`;
      for (let left = size; left > 0; left -= 65536) yield await read(Math.min(left, 65536));
      yield "\n";
      await read((512 - size % 512) % 512);
      layout.push({ header: header.toString("base64"), path, size });
    }
    const manifest = JSON.stringify(layout);
    // Never publish a layout larger than the restore reader's buffer.
    if (manifest.length > 64 * 1024 * 1024) throw new Error("Workspace has too many archive entries.");
    yield `M 100644 inline layout\ndata ${manifest.length}\n${manifest}\n\ndone\n`;
  } finally { input.destroy(); }
}

export async function* restoreTree(output: Readable, layout: RecordLayout[]) {
  const read = reader(output);
  for (const { header, path, size = 0 } of layout) {
    yield Buffer.from(header, "base64");
    if (!path) continue;
    // git cat-file --batch=blob frames each object with "blob\n" and "\n".
    if ((await read(5)).toString() !== "blob\n") throw new Error("Missing checkpoint blob.");
    for (let left = size; left > 0; left -= 65536) yield await read(Math.min(left, 65536));
    await read(1);
    yield Buffer.alloc((512 - size % 512) % 512);
  }
}
