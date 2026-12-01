// Run: PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npm run test:comments-live
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { after, before, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const pluginRoot = process.cwd();
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-comments-'));
const bundleDir = fs.mkdtempSync(path.join(pluginRoot, 'tests/.comments-'));
const commentsDir = path.join(fixture, 'src/comments');
const anchorFile = path.join(fixture, 'src/Example.tsx');
const author = { name: 'Tester', email: 'tester@example.com' };
let browser, server, origin;
const message = (id, content) => ({ id, content, author, createdAt: '2026-01-01T00:00:00Z', seenBy: ['Tester'] });
const meta = id => ({ id, context: { tab: 'app', pathname: '/' }, createdAt: '2026-01-01T00:00:00Z' });
function write(relative, value) {
  const file = path.join(commentsDir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}
function thread(id, content) {
  write(`${id}/thread.json`, meta(id));
  write(`${id}/c-first.json`, message('c-first', content));
}
async function openPage() {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.errors = [];
  page.on('pageerror', error => page.errors.push(error.message));
  await page.clock.install();
  await page.goto(origin);
  await page.getByText('Initial comment', { exact: true }).waitFor();
  return page;
}
async function poll(page) {
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/__comments-list')),
    page.clock.runFor(2100),
  ]);
  await page.waitForTimeout(60);
}
async function api(endpoint, body = {}) {
  const res = await fetch(`${origin}/${endpoint}`, { method: 'POST', body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  return res.json();
}

before(async () => {
  const ui = (await build({ bundle: true, write: false, format: 'iife',
    plugins: [{ name: 'context-fixture', setup(build) {
      build.onLoad({ filter: /ProtovibeContext\.tsx$/ }, () => ({ loader: 'js', contents:
        `export const useProtovibe = () => ({ previewMode: "dark", activeSourceId: "menu", currentBaseTarget: document.querySelector("[data-test-canvas]")?.contentDocument?.querySelector("button") ?? null,
          activeData: { file: ${JSON.stringify(anchorFile)}, nameEnd: [1, 4] }, runLockedMutation: fn => fn() });` }));
    } }],
    stdin: { resolveDir: pluginRoot, loader: 'tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { CommentsTab } from './src/ui/components/CommentsTab';
      const root = createRoot(document.getElementById('root'));
      window.renderPanel = (isActive = true) => root.render(<CommentsTab activeIframeTab="app" isActive={isActive} />);
      window.renderPanel();
    ` },
  })).outputFiles[0].text;
  const backendPath = path.join(bundleDir, 'backend.mjs');
  await build({ entryPoints: ['src/backend/comments-server.ts'], bundle: true, platform: 'node',
    format: 'esm', packages: 'external', outfile: backendPath });
  process.chdir(fixture); // Backend resolves its project-relative storage at import.
  const { registerCommentsMiddleware } = await import(pathToFileURL(backendPath).href);
  process.chdir(pluginRoot);
  const routes = new Map();
  registerCommentsMiddleware({ middlewares: { use: (url, handler) => routes.set(url, handler) } });
  server = createServer((req, res) => {
    if (routes.has(req.url)) return routes.get(req.url)(req, res);
    if (req.url === '/__take-snapshot') return res.end('{}');
    if (req.url === '/__specs-list') return res.end(JSON.stringify({ specs: [{ title: 'Design foundations' }] }));
    if (req.url === '/__profile') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ profile: author }));
    }
    if (req.url === '/canvas') return res.end('<html><body><div data-pv-comment-first>Original label</div></body></html>');
    if (req.url === '/ui.js') {
      res.setHeader('Content-Type', 'text/javascript');
      return res.end(ui);
    }
    const projectKey = req.url === '/second-prototype' ? 'second-prototype' : 'first-prototype';
    res.end(`<html><head><script id="pv-app-path-state" type="application/json">${JSON.stringify({ projectKey })}</script></head><body><div id="root" style="width:420px;height:800px"></div><script src="/ui.js"></script></body></html>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
});
beforeEach(() => {
  fs.rmSync(commentsDir, { recursive: true, force: true });
  thread('first', 'Initial comment');
  fs.writeFileSync(anchorFile, '<div />');
});
after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  fs.rmSync(fixture, { recursive: true, force: true });
  fs.rmSync(bundleDir, { recursive: true, force: true });
});

test('agent edits update list and open thread while preserving draft and focus; deleted thread returns to list', async () => {
  const page = await openPage();
  try {
    write('first/c-first.json', message('c-first', 'Edited by agent'));
    thread('second', 'New thread from agent');
    await poll(page);
    await page.getByText('New thread from agent', { exact: true }).waitFor();
    await page.getByText('Edited by agent', { exact: true }).click();
    await page.getByText('Thread', { exact: true }).waitFor();
    const reply = page.getByPlaceholder('Reply…');
    await reply.fill('My unfinished reply');
    await reply.evaluate(el => el.setSelectionRange(3, 3));
    write('first/c-first.json', message('c-first', 'Edited again'));
    write('first/c-reply.json', { ...message('c-reply', 'Agent reply'), createdAt: '2026-01-02T00:00:00Z' });
    write('first/thread.json', { ...meta('first'), status: 'accepted' });
    await poll(page);
    await page.getByText('Edited again', { exact: true }).waitFor();
    await page.getByText('Agent reply', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Accepted', exact: true }).waitFor();
    assert.equal(await reply.inputValue(), 'My unfinished reply');
    assert.deepEqual(await reply.evaluate(el => [document.activeElement === el, el.selectionStart]), [true, 3]);

    fs.rmSync(path.join(commentsDir, 'first'), { recursive: true });
    await poll(page);
    assert.equal(await reply.inputValue(), 'My unfinished reply');
    await poll(page);
    await poll(page);
    await page.getByPlaceholder('Search all comments…').waitFor();
    assert.equal(await page.getByText('Edited again', { exact: true }).count(), 0);
    await page.getByText('New thread from agent', { exact: true }).click();
    assert.equal(await page.getByPlaceholder('Reply…').inputValue(), '');
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
});

test('torn writes and temporary deletion keep the current thread and edit draft intact', async () => {
  const page = await openPage();
  try {
    await page.getByText('Initial comment', { exact: true }).click();
    await page.locator('[data-pv-comment-row="c-first"]').hover();
    await page.locator('[data-tooltip="Edit"]').click();
    const editor = page.locator('textarea').first();
    await editor.fill('Unfinished edit');
    write('first/c-first.json', '{');
    await poll(page);
    await poll(page);
    assert.equal(await editor.inputValue(), 'Unfinished edit');
    write('first/c-first.json', message('c-first', 'Completed disk edit'));
    await poll(page);
    assert.equal(await editor.inputValue(), 'Unfinished edit');
    fs.rmSync(path.join(commentsDir, 'first/thread.json'));
    await poll(page);
    write('first/thread.json', meta('first'));
    await poll(page);
    assert.equal(await editor.inputValue(), 'Unfinished edit');
    fs.rmSync(path.join(commentsDir, 'first/c-first.json'));
    await poll(page);
    await poll(page);
    await poll(page);
    assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).count(), 0);
    await page.getByPlaceholder('Reply…').fill('Reply after message deletion');
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
});

test('persistent unreadable files preserve edit drafts while healthy threads keep refreshing', async () => {
  const page = await openPage();
  try {
    await page.getByText('Initial comment', { exact: true }).click();
    await page.locator('[data-pv-comment-row="c-first"]').hover();
    await page.locator('[data-tooltip="Edit"]').click();
    const editor = page.locator('textarea').first();
    await editor.fill('Keep my edit until the file is readable');
    write('first/c-first.json', '{');
    thread('second', 'Healthy thread added during broken write');
    for (let i = 0; i < 4; i++) await poll(page);
    assert.equal(await editor.inputValue(), 'Keep my edit until the file is readable');
    assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).count(), 1);
    await page.getByRole('button', { name: 'Back to all threads' }).click();
    await page.getByText('Healthy thread added during broken write', { exact: true }).waitFor();
    await page.getByText('Initial comment', { exact: true }).waitFor();
    write('first/c-first.json', message('c-first', 'Recovered message'));
    await poll(page);
    await page.getByText('Recovered message', { exact: true }).waitFor();
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
});

test('Accepted persists through API and filters; stale poll cannot overwrite a local status change', async () => {
  const page = await openPage();
  try {
    await page.getByText('Initial comment', { exact: true }).click();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let captured;
    const capturedPromise = new Promise(resolve => { captured = resolve; });
    await page.route('**/__comments-list', async route => {
      const response = await route.fetch();
      captured();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.clock.runFor(2100);
    await capturedPromise;
    await page.getByRole('button', { name: 'No status', exact: true }).click();
    await page.getByRole('button', { name: 'Accepted', exact: true }).click();
    await page.getByRole('button', { name: 'Accepted', exact: true }).waitFor();
    release();
    await page.waitForTimeout(100);
    assert.equal(await page.getByRole('button', { name: 'Accepted', exact: true }).count(), 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(commentsDir, 'first/thread.json'))).status, 'accepted');
    await page.getByRole('button', { name: 'Back to all threads' }).click();
    await page.getByTestId('comments-filter-status').click();
    await page.getByRole('button', { name: 'Accepted', exact: true }).click();
    await page.getByText('Initial comment', { exact: true }).waitFor();
    await api('__comments-update-status', { threadId: 'first', status: 'closed' });
    await poll(page);
    assert.equal(await page.getByText('Initial comment', { exact: true }).count(), 0);
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
});

test('polling pauses for inactive and hidden panels, recovers after network failure', async () => {
  const page = await openPage();
  try {
    await page.evaluate(() => window.renderPanel(false));
    await page.waitForTimeout(100);
    let reads = 0;
    page.on('request', req => { if (req.url().endsWith('/__comments-list')) reads++; });
    write('first/c-first.json', message('c-first', 'While inactive'));
    await page.clock.runFor(6000);
    assert.equal(reads, 0);
    await page.evaluate(() => window.renderPanel(true));
    await page.getByText('While inactive', { exact: true }).waitFor();
    await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
    reads = 0;
    await page.clock.runFor(6000);
    assert.equal(reads, 0);
    await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: false }));
    await page.route('**/__comments-list', route => route.abort(), { times: 1 });
    await page.clock.runFor(2100);
    await page.waitForTimeout(60);
    assert.equal(await page.getByText('While inactive', { exact: true }).count(), 1);
    write('first/c-first.json', message('c-first', 'After reconnect'));
    await poll(page);
    await page.getByText('After reconnect', { exact: true }).waitFor();
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
});


test('pending writes pause reads and a failed reply keeps the draft', async () => {
  const page = await openPage();
  try {
    await page.getByText('Initial comment', { exact: true }).click();
    const reply = page.getByPlaceholder('Reply…');
    await reply.fill('Keep this reply on failure');
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/__comments-reply', async route => {
      await gate;
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Thread not found' }) });
    });
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    let reads = 0;
    page.on('request', req => { if (req.url().endsWith('/__comments-list')) reads++; });
    await page.evaluate(() => window.dispatchEvent(new Event('pv-comments-refresh')));
    await page.clock.runFor(6000);
    assert.equal(reads, 0);
    release();
    await page.getByText('Error: Thread not found', { exact: true }).waitFor();
    assert.equal(await reply.inputValue(), 'Keep this reply on failure');
    await poll(page);
    assert.equal(await reply.inputValue(), 'Keep this reply on failure');
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
});

test('snapshot diagnoses invalid files, preserves legacy compatibility and accepts new status', async () => {
  write('comment-legacy.json', { ...meta('legacy'), status: 'To review', comments: [message('old', 'Legacy')] });
  write('first/broken.json', '{');
  write('first/invalid.json', { id: 'invalid', content: 'Missing author' });
  const snapshot = await api('__comments-list');
  assert.deepEqual(snapshot.unreadable.sort(), ['first/broken.json', 'first/invalid.json']);
  assert.equal(snapshot.threads.find(t => t.id === 'legacy').status, 'review');
  assert.equal(snapshot.threads.find(t => t.id === 'first').comments.length, 1);
  await api('__comments-update-status', { threadId: 'legacy', status: 'accepted' });
  assert.equal((await api('__comments-list')).threads.find(t => t.id === 'legacy').status, 'accepted');
});

for (const mode of ['all', 'unread', 'search']) {
  test(`Next/Prev keeps the opening order after a reply (${mode}) until returning to the list`, async () => {
    thread('second', 'Middle comment');
    thread('third', 'Oldest comment');
    for (const [id, content, day] of [
      ['first', 'Initial comment', '03'], ['second', 'Middle comment', '02'], ['third', 'Oldest comment', '01'],
    ]) {
      write(`${id}/c-first.json`, {
        ...message('c-first', content), createdAt: `2026-01-${day}T00:00:00Z`, seenBy: [],
      });
    }
    const page = await openPage();
    try {
      if (mode === 'unread') {
        await page.getByTestId('comments-filter-status').click();
        await page.getByText('Unread', { exact: true }).click();
      } else if (mode === 'search') {
        await page.getByPlaceholder('Search all comments…').fill('comment');
      }
      await page.getByText('Middle comment', { exact: true }).click();
      await page.getByPlaceholder('Reply…').fill('My comment reply');
      await page.getByRole('button', { name: 'Reply', exact: true }).click();
      await page.getByText('My comment reply', { exact: true }).waitFor();
      // Even switching panels must preserve this browsing session.
      await page.evaluate(() => window.renderPanel(false));
      await page.waitForTimeout(60);
      await page.evaluate(() => window.renderPanel(true));
      await page.getByRole('button', { name: 'Next comment', exact: true }).click();
      await page.getByText('Oldest comment', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Next comment', exact: true }).isDisabled(), true);
      await page.getByRole('button', { name: 'Previous comment', exact: true }).click();
      await page.getByText('Middle comment', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Previous comment', exact: true }).click();
      await page.getByText('Initial comment', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Previous comment', exact: true }).isDisabled(), true);
      await page.getByRole('button', { name: 'Back to all threads' }).click();
      if (mode === 'unread') {
        // The refreshed unread list now excludes the threads just visited.
        assert.equal(await page.getByText('Middle comment', { exact: true }).count(), 0);
        await page.getByRole('button', { name: 'Clear filter', exact: true }).click();
      }
      await page.getByText('My comment reply', { exact: true }).click();
      assert.equal(await page.getByRole('button', { name: 'Previous comment', exact: true }).isDisabled(), true);
      await page.getByRole('button', { name: 'Next comment', exact: true }).click();
      await page.getByText('Initial comment', { exact: true }).waitFor();
      assert.deepEqual(page.errors, []);
    } finally { await page.close(); }
  });
}

test('navigation skips deleted neighbours and includes new threads only after returning to the list', async () => {
  thread('second', 'Middle comment');
  thread('third', 'Oldest comment');
  write('first/c-first.json', { ...message('c-first', 'Initial comment'), createdAt: '2026-01-03T00:00:00Z' });
  write('second/c-first.json', { ...message('c-first', 'Middle comment'), createdAt: '2026-01-02T00:00:00Z' });
  const page = await openPage();
  try {
    await page.getByText('Initial comment', { exact: true }).click();
    thread('newest', 'New comment');
    write('newest/c-first.json', { ...message('c-first', 'New comment'), createdAt: '2026-01-04T00:00:00Z' });
    fs.rmSync(path.join(commentsDir, 'second'), { recursive: true });
    await poll(page);
    await poll(page);
    await poll(page);
    assert.equal(await page.getByRole('button', { name: 'Previous comment', exact: true }).isDisabled(), true);
    await page.getByRole('button', { name: 'Next comment', exact: true }).click();
    await page.getByText('Oldest comment', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Previous comment', exact: true }).click();
    await page.getByText('Initial comment', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Back to all threads' }).click();
    await page.getByText('Initial comment', { exact: true }).click();
    await page.getByRole('button', { name: 'Previous comment', exact: true }).click();
    await page.getByText('New comment', { exact: true }).waitFor();
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
});

test('multiline wording survives live refresh, saving and toggling the preview', async () => {
  const page = await openPage();
  try {
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.dataset.testCanvas = '';
      frame.src = '/canvas';
      document.body.appendChild(frame);
    });
    const canvas = page.frameLocator('[data-test-canvas]');
    const label = canvas.locator('[data-pv-comment-first]');
    await label.evaluate(el => el.style.setProperty('white-space', 'nowrap', 'important'));
    await page.getByText('Initial comment', { exact: true }).click();
    await page.locator('[data-tooltip="Suggest wording change"]').click();
    const input = page.getByPlaceholder('Suggested wording…');
    const suggested = 'Original\n\nlabel <br>';
    await input.fill(suggested);
    await poll(page);
    assert.equal(await label.innerText(), suggested);
    assert.equal(await label.locator('br').count(), 0);
    assert.equal(await input.inputValue(), suggested);

    await input.fill('Single line');
    assert.equal(await label.evaluate(el => getComputedStyle(el).whiteSpace), 'nowrap');
    await input.fill(suggested);
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    const toggle = page.getByRole('switch', { name: 'Preview' });
    await toggle.waitFor();
    assert.equal(await page.getByText(suggested, { exact: true }).innerText(), suggested);
    const replyFile = fs.readdirSync(path.join(commentsDir, 'first')).find(f => f.startsWith('c-') && f !== 'c-first.json');
    const reply = JSON.parse(fs.readFileSync(path.join(commentsDir, 'first', replyFile), 'utf8'));
    assert.equal(reply.suggestions[0].suggested, suggested);
    await toggle.click();
    assert.equal(await label.innerText(), 'Original label');
    assert.equal(await label.evaluate(el => getComputedStyle(el).whiteSpace), 'nowrap');
    await toggle.click();
    assert.equal(await label.innerText(), suggested);
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
});

test('finishing a reply after Next does not erase the next thread draft', async () => {
  thread('second', 'Second comment');
  write('first/c-first.json', { ...message('c-first', 'Initial comment'), createdAt: '2026-01-03T00:00:00Z' });
  const page = await openPage();
  let release;
  try {
    await page.getByText('Initial comment', { exact: true }).click();
    const gate = new Promise(resolve => { release = resolve; });
    let captured;
    const capturedPromise = new Promise(resolve => { captured = resolve; });
    await page.route('**/__comments-reply', async route => {
      const response = await route.fetch();
      captured();
      await gate;
      await route.fulfill({ response });
    });
    await page.getByPlaceholder('Reply…').fill('Reply in the first thread');
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    await capturedPromise;
    await page.getByRole('button', { name: 'Next comment', exact: true }).click();
    await page.getByText('Second comment', { exact: true }).waitFor();
    await page.getByPlaceholder('Reply…').fill('Draft in the second thread');
    const refreshed = page.waitForResponse(r => r.url().endsWith('/__comments-list'));
    release();
    await refreshed;
    await page.waitForTimeout(60);
    assert.equal(await page.getByPlaceholder('Reply…').inputValue(), 'Draft in the second thread');
    assert.deepEqual(page.errors, []);
  } finally { release?.(); await page.close(); }
});

test('legacy message overlays do not report missing metadata, but malformed metadata still does', async () => {
  write('comment-legacy.json', { ...meta('legacy'), comments: [message('old', 'Legacy message')] });
  await api('__comments-set-seen', { threadId: 'legacy', commentId: 'old', name: 'Reviewer', seen: true });
  assert.equal(fs.existsSync(path.join(commentsDir, 'legacy/thread.json')), false);
  const snapshot = await api('__comments-list');
  assert.equal(snapshot.threads.find(t => t.id === 'legacy').comments[0].seenBy.includes('Reviewer'), true);
  assert.deepEqual(snapshot.unreadable, []);
  write('legacy/thread.json', '{');
  assert.deepEqual((await api('__comments-list')).unreadable, ['legacy/thread.json']);
  fs.rmSync(path.join(commentsDir, 'legacy/thread.json'));
  const page = await openPage();
  try {
    // The initial read must include this valid thread without waiting for polls.
    assert.equal(await page.getByText('Legacy message', { exact: true }).count(), 1);
  } finally { await page.close(); }
});

test('refresh event during temporary thread disappearance preserves the draft and still confirms permanent deletion', async () => {
  const page = await openPage();
  const original = path.join(commentsDir, 'first');
  const temporary = path.join(fixture, 'temporarily-moved-thread');
  try {
    await page.getByText('Initial comment', { exact: true }).click();
    await page.getByPlaceholder('Reply…').fill('Must survive a temporary missing directory');
    fs.renameSync(original, temporary);
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/__comments-list')),
      page.evaluate(() => window.dispatchEvent(new Event('pv-comments-refresh'))),
    ]);
    await page.waitForTimeout(100);
    fs.renameSync(temporary, original);
    assert.equal(await page.getByPlaceholder('Reply…').inputValue(), 'Must survive a temporary missing directory');
    await poll(page);
    assert.equal(await page.getByPlaceholder('Reply…').inputValue(), 'Must survive a temporary missing directory');
    fs.rmSync(original, { recursive: true });
    await poll(page);
    await poll(page);
    await poll(page);
    await page.getByPlaceholder('Search all comments…').waitFor();
    assert.deepEqual(page.errors, []);
  } finally {
    if (fs.existsSync(temporary)) fs.renameSync(temporary, original);
    await page.close();
  }
});

test('confirmed local deletions update immediately without waiting for polls', async () => {
  write('first/c-reply.json', { ...message('c-reply', 'Reply to delete'), createdAt: '2026-01-02T00:00:00Z' });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  try {
    // Pause automatic polling; the mutation refresh must be sufficient.
    await page.addInitScript(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
    await page.goto(origin);
    await page.getByText('Reply to delete', { exact: true }).click();
    await page.locator('[data-pv-comment-row="c-reply"]').hover();
    await page.locator('[data-tooltip="Delete"]').click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByText('Reply to delete', { exact: true }).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'More thread actions' }).click();
    await page.getByRole('button', { name: 'Delete thread', exact: true }).click();
    await page.getByRole('button', { name: 'Delete thread', exact: true }).click();
    await page.getByPlaceholder('Search all comments…').waitFor();
    assert.equal(await page.getByText('Initial comment', { exact: true }).count(), 0);
  } finally { await page.close(); }
});

// The authoring canvas already has the state open. Only a separate load of
// the pinned URL can tell whether a reader would see the same element.
async function postAppPin(page, beforePost, previewHead = '') {
  await page.route('**/pin-preview?view=menu', route => route.fulfill({
    contentType: 'text/html', body: `${previewHead}<div id="root"><button>Account settings</button></div>`,
  }));
  await page.evaluate(async precheck => {
    const canvas = document.createElement('iframe');
    canvas.dataset.testCanvas = '';
    canvas.src = '/pin-preview?view=menu#settings';
    const loaded = new Promise(resolve => { canvas.onload = resolve; });
    document.body.appendChild(canvas);
    await loaded;
    canvas.contentDocument.documentElement.dataset.theme = 'dark';
    if (precheck) canvas.contentDocument.querySelector('button').setAttribute('data-pv-loc-app-menu', '');
  }, !!beforePost);
  await page.getByRole('button', { name: 'Add comment', exact: true }).click();
  const probe = page.frameLocator('iframe[title="Check comment pin"]');
  if (beforePost) {
    await probe.getByText('Account settings').waitFor();
    await beforePost(probe);
  }
  await page.getByLabel('Comment', { exact: true }).fill('Clarify account settings');
  const response = page.waitForResponse('**/__comments-create-thread');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  const { thread } = await (await response).json();
  assert.equal(thread.context.pathname, '/pin-preview?view=menu#settings');
  return { thread, probe };
}

test('a missing app pin offers a post-save fix with the saved comment and element', async () => {
  const page = await openPage();
  try {
    const { thread } = await postAppPin(page, async probe => {
      await page.clock.runFor(5500);
      assert.equal(await page.getByRole('button', { name: 'Fix', exact: true }).count(), 0);
      await probe.locator('body').evaluate(el => el.dataset.prechecked = 'true');
    });
    const fix = page.getByRole('button', { name: 'Fix', exact: true });
    await fix.waitFor();
    assert.equal(await page.frameLocator('iframe[title="Check comment pin"]').locator('body').getAttribute('data-prechecked'), 'true');
    await page.evaluate(() => window.addEventListener('pv-open-prompt', e => { window.promptDetail = e.detail; }));
    await fix.click();
    const detail = await page.evaluate(() => window.promptDetail);
    assert.equal(detail.promptId, 'deep-link-states');
    for (const ref of [thread.anchorFile, `[data-pv-comment-${thread.id}]`, thread.comments[0].id, thread.context.pathname]) {
      assert.ok(detail.initialInput.includes(ref), ref);
    }
    await page.getByRole('button').filter({ hasText: 'Clarify account settings' }).click();
    await page.getByPlaceholder('Reply…').waitFor();
    assert.equal(await page.locator('iframe[title="Check comment pin"]').count(), 0);
    assert.equal(await fix.count(), 0);
  } finally { await page.close(); }
});

test('a pin hidden by CSS in every matching menu is reported missing', async () => {
  const page = await openPage();
  try {
    await postAppPin(page, async probe => {
      await probe.locator('#root').evaluate(root => {
        root.innerHTML = '<div style="opacity:0"><button data-pv-loc-app-menu>Account settings</button></div>' +
          '<button style="visibility:hidden" data-pv-loc-app-menu>Account settings</button>';
      });
      await page.clock.runFor(5500);
    });
    await page.getByRole('button', { name: 'Fix', exact: true }).waitFor();
  } finally { await page.close(); }
});

test('a pin that renders during the grace period returns directly to the highlighted list entry', async () => {
  const page = await openPage();
  try {
    const { thread, probe } = await postAppPin(page);
    await page.getByText('Comment added. Just a sec, checking if it’s correctly linked…', { exact: true }).waitFor();
    await probe.getByText('Account settings').waitFor();
    await page.clock.runFor(3000);
    await probe.locator('button').evaluate((el, id) => el.setAttribute('data-pv-comment-' + id, ''), thread.id);
    await page.clock.runFor(1100);
    await page.getByRole('button').filter({ hasText: 'Clarify account settings' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Fix', exact: true }).count(), 0);
    assert.equal(await page.locator('iframe[title="Check comment pin"]').count(), 0);
  } finally { await page.close(); }
});

test('a prechecked dark-mode element releases the preview before posting and skips the confirmation', async () => {
  const page = await openPage();
  try {
    let movesToPinUrl = 0;
    page.on('request', request => {
      if (request.isNavigationRequest() && request.url().includes('/pin-preview?')) movesToPinUrl++;
    });
    const previewHead = `<script>${fs.readFileSync(path.join(pluginRoot, 'src/lofi/runtime.js'), 'utf8')}</script>
      <style>html:not([data-theme=dark]) [data-pv-loc-app-menu] { display: none }</style>`;
    await postAppPin(page, async probe => {
      await probe.locator('button').evaluate(el => el.setAttribute('data-pv-loc-app-menu', ''));
      await page.clock.runFor(1100);
      assert.equal(await page.locator('iframe[title="Check comment pin"]').count(), 0);
    }, previewHead);
    await page.getByRole('button').filter({ hasText: 'Clarify account settings' }).waitFor();
    assert.equal(await page.getByRole('region', { name: 'Comment added' }).count(), 0);
    assert.equal(movesToPinUrl, 2); // Authoring canvas + one fresh preview.
  } finally { await page.close(); }
});

test('a fast submit saves immediately and bounds an inconclusive draft check', async () => {
  const page = await openPage();
  try {
    await postAppPin(page, async probe => {
      await probe.locator('#root').evaluate(el => el.replaceChildren());
    });
    await page.getByRole('region', { name: 'Comment added' }).waitFor();
    await page.getByText('Comment added. Just a sec, checking if it’s correctly linked…', { exact: true }).waitFor();
    await page.clock.runFor(5500);
    assert.ok(await page.getByText('Comment added. Just a sec, checking if it’s correctly linked…', { exact: true }).isVisible());
    assert.equal(await page.getByRole('button', { name: 'Fix', exact: true }).count(), 0);
    await page.clock.runFor(500);
    await page.getByRole('button').filter({ hasText: 'Clarify account settings' }).waitFor();
    assert.equal(await page.locator('iframe[title="Check comment pin"]').count(), 0);
  } finally { await page.close(); }
});

test('new thread status choices stay reachable after a long wording suggestion', async () => {
  const page = await openPage();
  const panel = page.getByTestId('comments-panel');
  const panelButton = name => panel.getByRole('button', { name, exact: true });
  const lastChoice = page.getByRole('button', { name: 'Closed', exact: true });
  try {
    await page.setViewportSize({ width: 800, height: 660 });
    await page.locator('#root').evaluate(root => { root.style.height = 'calc(100vh - 16px)'; });
    await panelButton('Add comment').click();
    await panelButton('No status').click();
    assert.ok((await lastChoice.boundingBox()).y > (await panelButton('No status').boundingBox()).y);
    await page.getByRole('button', { name: 'Minor', exact: true }).click();

    await panel.locator('[data-tooltip="Suggest wording change"]').click();
    await panel.getByPlaceholder('Suggested wording…').fill('Review the updated wording. '.repeat(60));
    await panelButton('Minor').scrollIntoViewIfNeeded();
    await page.clock.runFor(50);
    await panelButton('Minor').click();
    const last = await lastChoice.boundingBox();
    assert.ok(last.y + last.height <= (await panelButton('Minor').boundingBox()).y);
    await lastChoice.click();
    await panelButton('Closed').waitFor();
  } finally { await page.close(); }
});

test('a spec suggestion becomes a project only on submit and the composer remembers its ID after rename', async () => {
  const page = await openPage();
  const button = name => page.getByRole('button', { name, exact: true });
  const field = page.getByLabel('Project (optional)', { exact: true });
  try {
    await button('Add comment').click();
    await page.getByRole('heading', { name: 'New comment thread' }).waitFor();
    assert.equal(await page.getByText('Initial comment', { exact: true }).count(), 0);
    assert.equal(await page.getByPlaceholder('Search all comments…').count(), 0);
    await field.click();
    await button('Design foundations').click();
    await button('Back to all threads').click();
    assert.deepEqual((await api('__comments-list')).projects, []);
    await page.reload();
    await button('Add comment').click();
    assert.equal(await field.innerText(), 'Design foundations');
    await page.getByLabel('Comment', { exact: true }).fill('Check the design tokens');
    await button('Comment').click();
    await page.getByRole('button').filter({ hasText: 'Check the design tokens' }).waitFor();
    const { projects: [project], threads } = await api('__comments-list');
    assert.equal(threads.find(t => t.projectId === project.id).comments[0].content, 'Check the design tokens');
    await page.getByTestId('comments-filter-project').getByRole('button', { name: 'All projects' }).waitFor();
    await api('__comments-rename-project', { id: project.id, name: 'Foundations' });
    await page.reload();
    await button('Add comment').click();
    await page.waitForFunction(() => document.querySelector('#pv-comment-project')?.textContent === 'Foundations');
    await field.click();
    await button('Design foundations').waitFor();
    await button('No project').click();
    await page.reload();
    await button('Add comment').click();
    assert.equal(await field.innerText(), 'No project');
  } finally { await page.close(); }
});

test('a remembered draft project belongs to the prototype that selected it', async () => {
  const page = await openPage();
  const add = page.getByRole('button', { name: 'Add comment' });
  const field = page.getByLabel('Project (optional)');
  try {
    await add.click();
    await field.click();
    await page.getByRole('button', { name: 'Design foundations', exact: true }).click();
    await page.goto(origin + '/second-prototype');
    await add.click();
    assert.equal(await field.innerText(), 'No project');
    await page.goto(origin);
    await add.click();
    assert.equal(await field.innerText(), 'Design foundations');
  } finally { await page.close(); }
});

test('submitting before the project list loads preserves the remembered assignment', async () => {
  const { thread } = await api('__comments-move-project', { threadId: 'first', project: { name: 'Navigation' } });
  const page = await openPage();
  const add = page.getByRole('button', { name: 'Add comment' });
  try {
    await add.click();
    await page.getByLabel('Project (optional)').click();
    await page.getByRole('button', { name: 'Navigation', exact: true }).click();
    await page.route('**/__comments-list', route => route.abort());
    await page.reload();
    await add.click();
    await page.getByLabel('Comment', { exact: true }).fill('Review navigation');
    const result = page.waitForResponse(r => r.url().endsWith('/__comments-create-thread'));
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    assert.equal((await (await result).json()).thread.projectId, thread.projectId);
  } finally { await page.close(); }
});

test('moving a legacy thread, renaming inline and filtering search preserve project identities and messages', async () => {
  const legacy = { ...meta('legacy'), comments: [message('old', 'Legacy comment')] };
  write('comment-legacy.json', legacy);
  const { thread: first } = await api('__comments-move-project', { threadId: 'first', project: { name: 'Navigation' } });
  const page = await openPage();
  const button = name => page.getByRole('button', { name, exact: true });
  const move = async () => { await button('More thread actions').click(); await button('Move to project').click(); };
  try {
    await page.getByText('Legacy comment', { exact: true }).click();
    await move();
    await button('New project').click();
    await page.getByRole('textbox', { name: 'Project name' }).fill('Tutorial');
    await button('Save project name').click();
    await page.locator('span[title="Tutorial"]').waitFor();
    await move();
    await button('Tutorial').hover();
    await button('Rename Tutorial').click();
    const editor = page.getByRole('textbox', { name: 'Project name' });
    await editor.fill('Navigation');
    assert.equal(await button('Save project name').isDisabled(), true);
    await editor.fill('Tutorial content');
    await editor.press('Enter');
    await button('Tutorial content').click();
    await page.locator('span[title="Tutorial content"]').waitFor();
    await button('Back to all threads').click();
    const filter = page.getByTestId('comments-filter-project');
    await filter.getByRole('button').click();
    await button('Tutorial content').click();
    await page.getByPlaceholder('Search all comments…').fill('comment');
    await page.getByText('Legacy', { exact: false }).first().waitFor();
    assert.doesNotMatch(await page.locator('#root').innerText(), /Initial comment/);
    await page.getByPlaceholder('Search all comments…').fill('');
    await page.getByText('Legacy comment', { exact: true }).click();
    await move();
    await button('Navigation').click();
    await page.locator('span[title="Navigation"]').waitFor();
    assert.equal((await api('__comments-list')).threads.find(t => t.id === 'legacy').projectId, first.projectId);
    await move();
    await button('No project').click();
    await page.locator('span[title="Navigation"]').waitFor({ state: 'detached' });
    const persistedMeta = JSON.parse(fs.readFileSync(path.join(commentsDir, 'legacy/thread.json')));
    assert.equal('projectId' in persistedMeta, false);
    assert.equal('comments' in persistedMeta, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(commentsDir, 'comment-legacy.json'))), legacy);
  } finally { await page.close(); }
});

test('concurrent first assignments reuse one project and renaming touches no thread files', async () => {
  thread('second', 'Another discussion');
  const [a, b] = await Promise.all([
    api('__comments-move-project', { threadId: 'first', project: { name: ' Navigation ' } }),
    api('__comments-move-project', { threadId: 'second', project: { name: 'navigation' } }),
  ]);
  assert.equal(a.thread.projectId, b.thread.projectId);
  const file = path.join(commentsDir, 'first/thread.json');
  const before = fs.readFileSync(file, 'utf8');
  await api('__comments-rename-project', { id: a.thread.projectId, name: 'Wayfinding' });
  const { projects } = await api('__comments-list');
  assert.deepEqual(projects, [{ id: a.thread.projectId, name: 'Wayfinding' }]);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('an unreadable project leaves unrelated threads and existing project assignments usable', async () => {
  thread('project-broken', 'Before refresh');
  const { thread: first } = await api('__comments-move-project', { threadId: 'first', project: { name: 'Navigation' } });
  const page = await openPage();
  try {
    write('project-broken.json', '{');
    write('project-broken/c-first.json', message('c-first', 'After refresh'));
    await poll(page);
    await page.getByText('After refresh', { exact: true }).waitFor();
    const { thread } = await api('__comments-move-project', { threadId: 'project-broken', project: { id: first.projectId } });
    assert.equal(thread.projectId, first.projectId);
    assert.equal(fs.readFileSync(path.join(commentsDir, 'project-broken.json'), 'utf8'), '{');
  } finally { await page.close(); }
});

test('one saved project can be searched and filtered separately from unassigned comments', async () => {
  const page = await openPage();
  const filter = page.getByTestId('comments-filter-project');
  const button = name => page.getByRole('button', { name, exact: true });
  const search = page.getByRole('textbox', { name: 'Search projects' });
  try {
    assert.equal(await filter.count(), 0);
    thread('assigned', 'Assigned comment');
    await api('__comments-move-project', { threadId: 'assigned', project: { name: 'Navigation' } });
    await poll(page);
    await page.getByRole('textbox', { name: 'Search all comments' }).fill('comment');
    await filter.getByRole('button', { name: 'All projects' }).click();
    assert.ok(await search.evaluate(el => el === document.activeElement));
    await search.fill('missing');
    await page.getByRole('status').getByText('No matches.').waitFor();
    await search.fill('  nAV  ');
    assert.equal(await button('No project').count(), 0);
    await button('Navigation').click();
    await page.getByText('Assigned', { exact: false }).first().waitFor();
    assert.doesNotMatch(await page.locator('#root').innerText(), /Initial comment/i);
    await filter.getByRole('button', { name: 'Navigation' }).click();
    assert.equal(await search.inputValue(), '');
    await button('No project').click();
    assert.match(await page.locator('#root').innerText(), /Initial comment/i);
    assert.doesNotMatch(await page.locator('#root').innerText(), /Assigned comment/i);
    await filter.getByRole('button', { name: 'Clear filter' }).click();
    assert.match(await page.locator('#root').innerText(), /Assigned comment/i);
  } finally { await page.close(); }
});

test('project IDs named all or none remain distinct from built-in filter choices', async () => {
  for (const id of ['all', 'none']) {
    write(`project-${id}.json`, { id, name: `Project ${id}` });
    thread(id, `Assigned to ${id}`);
    write(`${id}/thread.json`, { ...meta(id), projectId: id });
  }
  const page = await openPage();
  const filter = page.getByTestId('comments-filter-project');
  try {
    for (const id of ['all', 'none']) {
      await filter.getByRole('button').first().click();
      await page.getByRole('button', { name: `Project ${id}`, exact: true }).click();
      await page.getByText(`Assigned to ${id}`, { exact: true }).waitFor();
      assert.equal(await page.getByText('Initial comment', { exact: true }).count(), 0);
    }
    await filter.getByRole('button').first().click();
    await page.getByRole('button', { name: 'No project', exact: true }).click();
    await page.getByText('Initial comment', { exact: true }).waitFor();
    assert.equal(await page.getByText('Assigned to none', { exact: true }).count(), 0);
  } finally { await page.close(); }
});

test('project search filters both pickers, deduplicates Specs and can start a project from the query', async () => {
  await api('__comments-move-project', { threadId: 'first', project: { name: 'Design foundations' } });
  const page = await openPage();
  const button = name => page.getByRole('button', { name, exact: true });
  const search = page.getByRole('textbox', { name: 'Search projects' });
  const field = page.getByLabel('Project (optional)', { exact: true });
  try {
    await page.route('**/__specs-list', route => route.fulfill({ json: {
      specs: [{ title: 'DESIGN FOUNDATIONS' }, { title: 'Design tokens' }, { title: 'Navigation' }],
    } }));
    await button('Add comment').click();
    await field.click();
    await button('Navigation').waitFor();
    assert.ok(await search.evaluate(el => el === document.activeElement));
    await search.fill('  sIGn  ');
    await button('Design foundations').waitFor();
    await button('Design tokens').waitFor();
    assert.equal(await button('DESIGN FOUNDATIONS').count(), 0);
    assert.equal(await button('Navigation').count(), 0);
    await button('Clear search').click();
    await button('Navigation').waitFor();

    await search.fill('Content audit');
    await page.getByRole('status').getByText('No matching projects.').waitFor();
    await button('New project').click();
    assert.equal(await page.getByLabel('Project name', { exact: true }).inputValue(), 'Content audit');
    await button('Save project name').click();
    assert.equal(await field.innerText(), 'Content audit');
    await field.click();
    assert.equal(await search.inputValue(), '');
    await search.fill('AUDIT');
    await button('Content audit').waitFor();
    assert.equal(await button('Design foundations').count(), 0);
    await search.press('Escape');
    await button('Back to all threads').click();
    assert.equal((await api('__comments-list')).projects.length, 1);

    await page.getByText('Initial comment', { exact: true }).click();
    await button('More thread actions').click();
    await button('Move to project').click();
    assert.equal(await search.inputValue(), '');
    await search.fill('TOK');
    assert.equal(await button('Design foundations').count(), 0);
    await button('Design tokens').click();
    await page.locator('span[title="Design tokens"]').waitFor();
    assert.equal((await api('__comments-list')).projects.length, 2);
  } finally { await page.close(); }
});

test('long project lists scroll independently and narrow inline editors keep both actions visible', async () => {
  const names = Array.from({ length: 40 }, (_, i) => `Project ${String(i).padStart(2, '0')} with a long display name`);
  names.forEach((name, i) => write(`project-p${i}.json`, { id: `p${i}`, name }));
  write('first/thread.json', { ...meta('first'), projectId: 'p0' });
  const page = await openPage();
  const button = name => page.getByRole('button', { name, exact: true });
  const list = page.getByRole('group', { name: 'Project choices' });
  const create = button('New project');
  const search = page.getByRole('textbox', { name: 'Search projects' });
  const centerIsClickable = locator => locator.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  try {
    await page.setViewportSize({ width: 600, height: 330 });
    await page.locator('#root').evaluate(el => { el.style.width = '224px'; });
    for (const mode of ['compose', 'move']) {
      if (mode === 'compose') {
        await button('Add comment').click();
        await page.getByLabel('Project (optional)').click();
      } else {
        await page.getByText('Initial comment', { exact: true }).click();
        await button('More thread actions').click();
        await button('Move to project').click();
      }
      await button('Design foundations').waitFor();
      const footerBefore = await create.boundingBox();
      const searchBefore = await search.boundingBox();
      assert.ok(await centerIsClickable(create));
      await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
      assert.ok(await list.evaluate(el => el.scrollTop > 0));
      assert.deepEqual(await create.boundingBox(), footerBefore);
      assert.deepEqual(await search.boundingBox(), searchBefore);

      const choice = button(names.at(-1));
      const rename = button(`Rename ${names.at(-1)}`);
      await page.mouse.move(0, 0);
      assert.equal(await rename.evaluate(el => getComputedStyle(el).opacity), '0');
      await choice.hover();
      assert.equal(await rename.evaluate(el => getComputedStyle(el).opacity), '1');
      const text = await choice.locator('span').boundingBox();
      const pencil = await rename.boundingBox();
      assert.ok(pencil.x >= text.x + text.width - 1 && pencil.x < text.x + text.width + 8);
      await page.mouse.move(0, 0);
      await choice.focus();
      await choice.press('Tab');
      assert.ok(await rename.evaluate(el => el === document.activeElement && getComputedStyle(el).opacity === '1'));
      await rename.press('Enter');
      await page.getByLabel('Project name', { exact: true }).fill('Wayfinding');
      assert.ok(await list.evaluate(el => el.scrollWidth === el.clientWidth));
      assert.ok(await centerIsClickable(button('Save project name')));
      assert.ok(await centerIsClickable(button('Cancel editing')));
      await button('Cancel editing').click();
      await create.click();
      await page.getByLabel('Project name', { exact: true }).fill('Another project');
      assert.ok(await centerIsClickable(button('Save project name')));
      await page.getByLabel('Project name', { exact: true }).press('Escape');
      if (mode === 'compose') await button('Back to all threads').click();
    }
  } finally { await page.close(); }
});
