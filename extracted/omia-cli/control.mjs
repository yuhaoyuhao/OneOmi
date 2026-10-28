#!/usr/bin/env node
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function submitControlRequest(request, { home = process.env.OMIA_HOME || join(homedir(), '.omia'), timeout = 15000 } = {}) {
  await mkdir(home, { recursive: true });
  const lock = join(home, 'agent-control.lock');
  const deadline = Date.now() + timeout;
  // Never steal an active lock or replay a timed-out action.
  for (;;) { try { await mkdir(lock); break; } catch (e) { if (e.code !== 'EEXIST') throw e; if (Date.now() > deadline) throw new Error('Omia control is busy; retry after the active request finishes'); await sleep(80); } }
  const id = randomUUID();
  const resultFile = join(home, `agent-control-result-${id}.json`);
  const temp = join(home, `agent-control-${id}.tmp`);
  try {
    await writeFile(temp, JSON.stringify({ ...request, id, at: new Date().toISOString() }));
    await rename(temp, join(home, 'agent-control-request.json'));
    while (Date.now() < deadline) {
      let result;
      try { result = JSON.parse(await readFile(resultFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e; }
      if (result?.id === id) { if (!result.ok) throw new Error(result.error || 'Omia rejected the request'); return result; }
      await sleep(80);
    }
    throw new Error('Omia did not respond. Open the updated Omia app; inspect current state before retrying an action.');
  } finally {
    // Invalidate the pending request before releasing ownership.
    await writeFile(join(home, 'agent-control-request.json'), '{}');
    await rm(temp, { force: true }); await rm(resultFile, { force: true }); await rm(lock, { recursive: true, force: true });
  }
}
export async function saveImage(result, out) {
  if (!result.image) return result;
  const dir = resolve(out || join(tmpdir(), `omia-ui-${randomUUID()}`));
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'view.png');
  await writeFile(path, Buffer.from(result.image.replace(/^data:image\/png;base64,/, ''), 'base64'));
  const { image, ...rest } = result;
  return { ...rest, png: [path] };
}
async function main() {
  const [op = 'snapshot', ...args] = process.argv.slice(2);
  const req = { op }; let out;
  for (let i = 0; i < args.length; i++) {
    const key = args[i].replace(/^--/, '');
    if (key === 'png') { req.png = true; continue; }
    const value = args[++i]; if (value === undefined) throw new Error(`Missing value for ${key}`);
    if (key === 'out') out = value;
    else if (key === 'viewer') req.viewer = JSON.parse(value);
    else if (key === 'amount') req.amount = Number(value);
    else if (['snapshot', 'path', 'target', 'value', 'key', 'expectedPath'].includes(key)) req[key] = value;
    else throw new Error(`Unknown option ${key}`);
  }
  process.stdout.write(JSON.stringify(await saveImage(await submitControlRequest(req), out), null, 2) + '\n');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => { process.stderr.write(e.message + '\n'); process.exitCode = 1; });
