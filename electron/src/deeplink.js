const path = require('node:path');
const { app, ipcMain } = require('electron');

// protovibe://x/y?q → http://127.0.0.1:<port>/x/y?q
// The URL "host" becomes the first path segment; the SPA's router owns
// interpretation. Annotation and comment links are delivered to the current renderer instead.
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const EDITOR_TARGETS = ['annotation', 'comment'];

function parseEditorLink(url) {
  if (url.protocol !== 'protovibe:' || url.port || url.username || url.password || url.search || url.hash) return null;
  const ids = url.pathname.slice(1).split('/');
  if (!ids.every(id => ID.test(id))) return null;
  if (url.hostname === 'comment' && ids.length === 1) return { threadId: ids[0] };
  if (url.hostname === 'annotation' && ids.length === 2 && !ids.includes('spec')) {
    return { specId: ids[0], itemId: ids[1] };
  }
  return null;
}
class Deeplink {
  constructor() {
    this.managerUrl = null;
    this.getWindow = () => null;
    this.queue = [];
    this.pendingEditorLink = null;
    this.readyTargets = new Set();
  }

  // Must run before app 'ready' so cold-start open-url events are caught.
  register({ getWindow }) {
    this.getWindow = getWindow;
    for (const target of EDITOR_TARGETS) {
      ipcMain.on(`deeplink:${target}s-ready`, (event) => {
        const contents = this.getWindow()?.webContents;
        if (event.sender !== contents || event.senderFrame !== contents?.mainFrame) return;
        this.readyTargets.add(target);
        this.deliverEditorLink();
      });
      ipcMain.on(`deeplink:${target}s-not-ready`, (event) => {
        const contents = this.getWindow()?.webContents;
        if (event.sender === contents && event.senderFrame === contents?.mainFrame) this.readyTargets.delete(target);
      });
    }
    if (app.isPackaged) {
      app.setAsDefaultProtocolClient('protovibe');
    } else {
      // Dev registration on macOS needs the explicit exec form.
      app.setAsDefaultProtocolClient('protovibe', process.execPath, [path.resolve(app.getAppPath())]);
    }
    app.on('open-url', (event, url) => {
      event.preventDefault();
      this.handle(url);
    });
    app.on('second-instance', (_event, argv) => {
      const win = this.getWindow();
      if (win) {
        if (win.isMinimized()) win.restore();
        win.focus();
      }
      const link = argv.find((a) => a.startsWith('protovibe://'));
      if (link) this.handle(link);
    });
    const initialLink = process.argv.find((arg) => arg.startsWith('protovibe://'));
    if (initialLink) this.handle(initialLink);
  }

  // Full document navigations replace the preload and its subscriptions.
  attachWindow(win) {
    win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) this.readyTargets.clear();
    });
  }

  deliverEditorLink() {
    const win = this.getWindow();
    const link = this.pendingEditorLink;
    if (!win || !link || !this.readyTargets.has(link.target)) return;
    this.pendingEditorLink = null;
    win.webContents.send(`deeplink:${link.target}`, link.payload);
  }

  setManagerUrl(url) {
    this.managerUrl = url;
    while (this.queue.length) this.navigate(this.queue.shift());
  }

  handle(rawUrl) {
    if (!this.managerUrl) {
      this.queue.push(rawUrl);
      return;
    }
    this.navigate(rawUrl);
  }

  navigate(rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return;
    }
    if (parsed.protocol !== 'protovibe:') return;
    const win = this.getWindow();
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    if (EDITOR_TARGETS.includes(parsed.hostname)) {
      const payload = parseEditorLink(parsed);
      if (payload) {
        this.pendingEditorLink = { target: parsed.hostname, payload };
        this.deliverEditorLink();
      }
      return;
    }
    // Bare protovibe:// just brings the app to the front (e.g. the OAuth
    // "Back to Protovibe" link) — don't blow away the current UI state.
    const segments = [parsed.host, parsed.pathname.replace(/^\/+/, '')].filter(Boolean);
    if (!segments.length && !parsed.search) return;
    win.loadURL(`${this.managerUrl}/${segments.join('/')}${parsed.search}`);
  }
}

module.exports = { Deeplink };
