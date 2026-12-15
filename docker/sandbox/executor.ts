// Imports workspace files or executes one Pi tool in Docker, returning JSON-line results without an agent loop.
import { mkdir, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import {
  createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
  createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition, createBashToolDefinition,
} from '@earendil-works/pi-coding-agent';

const factories = {
  read: createReadToolDefinition, write: createWriteToolDefinition, edit: createEditToolDefinition,
  grep: createGrepToolDefinition, find: createFindToolDefinition, ls: createLsToolDefinition,
  bash: createBashToolDefinition,
};
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
try {
  let input = '';
  process.stdin.setEncoding('utf8');
  let bytes = 0;
  for await (const chunk of process.stdin) {
    input += chunk;
    bytes += Buffer.byteLength(chunk);
    if (bytes > 48 * 1024 * 1024) throw new Error('Request exceeds executor input limit.');
  }
  const request = JSON.parse(input);
  if (request.operation === 'seed') {
    for (const file of request.files) {
      const target = posix.resolve('/workspace', file.path);
      if (!target.startsWith('/workspace/')) throw new Error('Invalid import path.');
      await mkdir(posix.dirname(target), { recursive: true });
      await writeFile(target, Buffer.from(file.data, 'base64'), { mode: file.executable ? 0o755 : 0o644 });
    }
    send({ type: 'result', result: { content: [{ type: 'text', text: 'Workspace imported.' }], details: {} } });
  } else {
    if (!Object.hasOwn(factories, request.name)) throw new Error('Unknown sandbox tool.');
    const tool = factories[request.name as keyof typeof factories]('/workspace');
    const result = await tool.execute(request.id, request.args, undefined,
      (partial) => send({ type: 'update', result: partial }), undefined as never);
    send({ type: 'result', result });
  }
} catch (error) {
  send({ type: 'error', message: error instanceof Error ? error.message : 'Sandbox executor failed.' });
  process.exitCode = 1;
}
