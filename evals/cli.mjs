// Keep the Python environment locked and load provider settings only into the controller.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const child = spawn('uv', ['run', '--frozen', 'python', '-m', 'zuse_harbor', ...process.argv.slice(2)], {
  cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: 'inherit', env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1',
    UV_CACHE_DIR: fileURLToPath(new URL('.cache/uv', import.meta.url)) },
});
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
process.on('SIGINT', () => child.kill('SIGINT'));
process.on('SIGTERM', () => child.kill('SIGTERM'));
