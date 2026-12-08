// Build the plugin before running. All requests operate on a temporary project.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';

test('spec moves adopt a legacy list, remain undoable and include later specs', async t => {
  const cwd = process.cwd();
  const project = await mkdtemp(path.join(tmpdir(), 'pv-spec-order-'));
  process.chdir(project);
  t.after(async () => {
    process.chdir(cwd);
    await rm(project, { recursive: true, force: true });
  });
  const { protovibePlugin } = await import('../dist/index.js');
  const server = await createServer({
    configFile: false, plugins: protovibePlugin(), logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0 },
  });
  t.after(() => server.close());
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  async function post(url, body = {}) {
    const response = await fetch(origin + url, { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  }
  const list = async () => (await post('/__specs-list')).specs.map(s => s.id);
  const move = (specId, targetId, side) => post('/__specs-move', { specId, targetId, side });
  const orderFile = 'src/specs/order.json';
  for (const [id, createdAt] of [['c', '2026-02-01'], ['b', '2026-01-01'], ['a', '2026-01-01']]) {
    const dir = path.join('src/specs', id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'spec.json'), JSON.stringify({ id, title: id, createdAt }));
  }
  assert.deepEqual(await list(), ['a', 'b', 'c']);
  await move('a', 'b', 'before'); // Already there.
  assert.equal(existsSync(orderFile), false);
  const moveAcrossList = () => fetch(origin + '/__specs-move', {
    method: 'POST', body: JSON.stringify({ specId: 'c', targetId: 'a', side: 'before' }),
  });
  const metaFile = 'src/specs/b/spec.json';
  const originalMeta = await readFile(metaFile, 'utf8');
  await writeFile(metaFile, '{');
  assert.equal((await moveAcrossList()).status, 409);
  assert.equal(existsSync(orderFile), false);
  await writeFile(metaFile, originalMeta);
  await writeFile(orderFile, '[');
  assert.equal((await moveAcrossList()).status, 409);
  assert.equal(await readFile(orderFile, 'utf8'), '[');
  await rm(orderFile);

  // A broken item affects a count, but all documents still have a known position.
  await writeFile('src/specs/b/a-broken.json', '{');
  await move('c', 'a', 'before');
  assert.deepEqual(JSON.parse(await readFile(orderFile, 'utf8')), ['c', 'a', 'b']);
  const viewer = await (await fetch(origin + '/specs-data.json')).json();
  assert.deepEqual(viewer.specs.map(b => b.spec.id), await list());
  await post('/__undo');
  assert.equal(existsSync(orderFile), false);
  assert.deepEqual(await list(), ['a', 'b', 'c']);
  await post('/__redo');
  assert.deepEqual(await list(), ['c', 'a', 'b']);

  await post('/__specs-create', { id: 'd', title: 'New spec' });
  assert.deepEqual(await list(), ['c', 'a', 'b', 'd']);
  await post('/__specs-delete', { specId: 'a' });
  assert.deepEqual(await list(), ['c', 'b', 'd']);
  const stale = await fetch(origin + '/__specs-move', {
    method: 'POST', body: JSON.stringify({ specId: 'c', targetId: 'a', side: 'after' }),
  });
  assert.equal(stale.status, 409);
  await move('c', 'd', 'after');
  assert.deepEqual(await list(), ['b', 'd', 'c']);
  await move('c', 'd', 'after'); // A retry is a no-op, including in history.
  await post('/__undo');
  assert.deepEqual(await list(), ['c', 'b', 'd']);
});
