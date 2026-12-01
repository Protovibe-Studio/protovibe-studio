// Build the plugin and run the template dev server before this test.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';

let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined }); });
after(async () => { await browser?.close(); });

const context = { tab: 'app', pathname: '/?dialog=open#details' };
const author = { name: 'Designer', email: '' };
const createdAt = '2026-01-01T00:00:00Z';
const thread = { id: 'ab12cd34ef', context, createdAt, comments: [
  { id: 'c-first', author, content: 'Review the dialog', createdAt },
] };

async function openEditor(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(10000);
  const threads = [];
  await page.route('**/__comments-list', r => r.fulfill({ json: { threads, projects: [], unreadable: [] } }));
  await page.addInitScript(() => {
    if (window !== window.top) return;
    window.electronAPI = {
      onAnnotationLink(callback) {
        window.openAnnotationLink = callback;
        return () => { delete window.openAnnotationLink; };
      },
      onCommentLink(callback) {
        window.openThreadLink = callback;
        return () => { delete window.openThreadLink; };
      },
    };
    localStorage.setItem('pv-comments-filter-scope', 'selection');
  });
  await page.goto(`${process.env.PROTOVIBE_TEST_URL || 'http://localhost:3000'}/protovibe.html`);
  await page.waitForFunction(() => typeof window.openThreadLink === 'function');
  return { page, threads };
}
const openLink = (page, threadId = thread.id) => page.evaluate(id => window.openThreadLink({ threadId: id }), threadId);

test('a link opens a newly written thread from live preview and restores the canvas', async t => {
  const { page, threads } = await openEditor(t);
  await page.locator('[data-tooltip="Enable live preview"]').click();
  await page.locator('[data-tooltip="Back to editor"]').waitFor();
  threads.push(thread);
  await openLink(page);
  await page.getByText(thread.comments[0].content, { exact: true }).waitFor();
  await page.getByPlaceholder('Reply…').waitFor();
  await page.waitForFunction(path => {
    const loc = document.querySelector('[data-testid="app-preview"]').contentWindow.location;
    return loc.pathname + loc.search + loc.hash === path;
  }, context.pathname);
});

test('the thread menu copies the collaborator link for the open thread', async t => {
  const { page, threads } = await openEditor(t);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  threads.push(thread);
  await openLink(page);
  await page.getByRole('button', { name: 'More thread actions' }).click();
  await page.getByRole('button', { name: 'Copy link for collaborators' }).click();
  await page.getByText('Link copied to clipboard', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()),
    'https://protovibe-studio.github.io/open/?url=protovibe%3A%2F%2Fcomment%2Fab12cd34ef');
});

test('missing, unreadable and repeated links preserve the open reply draft', async t => {
  const { page, threads } = await openEditor(t);
  threads.push(thread);
  await openLink(page);
  const reply = page.getByPlaceholder('Reply…');
  await reply.fill('Unsaved reply');
  await openLink(page);
  await openLink(page, 'absent');
  await page.getByText('This comment thread was not found in the current project.').waitFor();
  await page.route('**/__comments-list', r => r.fulfill({ json: { threads, projects: [], unreadable: ['broken/thread.json'] } }));
  await openLink(page, 'broken');
  await page.getByText('Could not load this comment thread. Please try again.').waitFor();
  assert.equal(await reply.inputValue(), 'Unsaved reply');
});

test('a later comment link supersedes an annotation that is still loading', async t => {
  const { page, threads } = await openEditor(t);
  threads.push(thread);
  let finishRead;
  const wait = new Promise(resolve => { finishRead = resolve; });
  await page.route('**/__specs-get', async route => {
    await wait;
    await route.fulfill({ json: { spec: null, items: [] } });
  });
  const requested = page.waitForRequest('**/__specs-get');
  await page.evaluate(() => { window.pendingRead = window.openAnnotationLink({ specId: 'old', itemId: 'a-old' }); });
  await requested;
  try {
    await openLink(page);
  } finally { finishRead(); }
  await page.evaluate(() => window.pendingRead);
  assert.equal(await page.getByText('This annotation was not found in the current project.').count(), 0);
  await page.getByPlaceholder('Reply…').waitFor();
});

test('a link reveals a hidden reply draft and works after backing out of the thread', async t => {
  const { page, threads } = await openEditor(t);
  const other = { ...thread, id: 'other', comments: [{ ...thread.comments[0], content: 'Second thread' }] };
  threads.push(thread, other);
  await openLink(page);
  const reply = page.getByPlaceholder('Reply…');
  await reply.fill('Work in progress');
  await page.locator('[data-tooltip="Enable live preview"]').click();
  await openLink(page, other.id);
  await page.getByText('Finish your comment draft, then open the link again.').waitFor();
  assert.equal(await reply.isVisible(), true);
  assert.equal(await reply.inputValue(), 'Work in progress');
  await page.getByRole('button', { name: 'Back to all threads' }).click();
  await openLink(page, other.id);
  await reply.waitFor();
  await page.locator('[data-pv-comment-row]').filter({ hasText: 'Second thread' }).waitFor();
  assert.equal(await reply.inputValue(), '');
});

test('a Components thread selects its anchor in Components when App contains the same component', async t => {
  const { page, threads } = await openEditor(t);
  threads.push({ ...thread, context: { tab: 'components', componentName: 'Button' } });
  for (const selector of ['[data-testid="app-preview"]', 'iframe[src="/components.html"]']) {
    await page.frameLocator(selector).locator('body').evaluate((body, id) => {
      const button = body.ownerDocument.createElement('button');
      button.setAttribute('data-pv-comment-' + id, '');
      body.appendChild(button);
    }, thread.id);
  }
  await openLink(page);
  const selected = `[data-pv-comment-${thread.id}][data-pv-runtime-id]`;
  await page.frameLocator('iframe[src="/components.html"]').locator(selected).waitFor({ state: 'attached', timeout: 5000 });
  assert.equal(await page.frameLocator('[data-testid="app-preview"]').locator(selected).count(), 0);
});
