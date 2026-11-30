const path = require('node:path');
const { BrowserWindow, Menu, MenuItem, clipboard } = require('electron');

// Wire up a native right-click context menu with the standard editing
// actions. Chromium disables the default context menu in packaged apps, so
// without this the user can't copy/paste text via right-click.
function attachContextMenu(win) {
  win.webContents.on('context-menu', (_event, params) => {
    const menu = new Menu();
    const { editFlags } = params;
    const hasText = params.selectionText.trim().length > 0;
    const isEditable = params.isEditable;

    if (isEditable || hasText) {
      menu.append(new MenuItem({ role: 'cut', enabled: isEditable && editFlags.canCut }));
      menu.append(new MenuItem({ role: 'copy', enabled: editFlags.canCopy }));
      menu.append(
        new MenuItem({
          role: 'paste',
          enabled: isEditable && editFlags.canPaste && clipboard.readText().length > 0,
        }),
      );
      menu.append(new MenuItem({ type: 'separator' }));
      menu.append(new MenuItem({ role: 'selectAll', enabled: editFlags.canSelectAll }));
      menu.popup({ window: win });
    }
  });
}

function createSplashWindow() {
  const win = new BrowserWindow({
    width: 520,
    height: 360,
    resizable: false,
    fullscreenable: false,
    title: 'Protovibe',
    backgroundColor: '#0f1117',
    webPreferences: {
      preload: path.join(__dirname, '..', 'splash', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.removeMenu?.();
  win.loadFile(path.join(__dirname, '..', 'splash', 'provision.html'));
  return win;
}

// The manager SPA talks to its own /api backend and deep links arrive as plain
// URL navigations, except annotation links delivered through the preload.
// The preload also exposes an openExternal bridge, for local URLs the UI wants handed to the system browser rather than
// opened in-app (see src/preload.js). The editor is a same-window navigation
// from the manager, so it inherits this preload.
function createMainWindow(url) {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 800,
    minHeight: 560,
    title: 'Protovibe',
    backgroundColor: '#0f1117',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  attachContextMenu(win);
  // The width/height above stay as the un-maximized restore size.
  win.maximize();
  win.loadURL(url);
  return win;
}

function addUpdateMenuItem(checkForUpdates) {
  const menu = Menu.getApplicationMenu();
  const appMenu = menu.items[0].submenu;
  const about = appMenu.items.findIndex((item) => item.role === 'about');
  appMenu.insert(about + 1, new MenuItem({ label: 'Check for Updates…', click: checkForUpdates }));
  Menu.setApplicationMenu(menu);
}

module.exports = { createSplashWindow, createMainWindow, addUpdateMenuItem };
