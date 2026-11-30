const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const { createInstallGate, InstallTimeoutError } = require('../src/install-gate');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const available = (version) => ({ isUpdateAvailable: true, updateInfo: { version } });

function fixture() {
  const updater = new EventEmitter();
  const nativeUpdater = new EventEmitter();
  const mainWindow = { isDestroyed: () => false };
  const sheets = [];
  const timers = [];
  const dialog = {
    showMessageBox(parent, options) {
      assert.equal(parent, mainWindow);
      const { promise, resolve } = Promise.withResolvers();
      const answer = (response) => resolve({ response });
      options.signal?.addEventListener('abort', () => answer(options.cancelId));
      sheets.push({ ...options, answer });
      return promise;
    },
  };
  const app = { isPackaged: true, getVersion: () => '1.0.0' };
  const modules = {
    electron: { app, dialog, autoUpdater: nativeUpdater },
    'electron-updater': { autoUpdater: updater },
    './install-gate': { InstallTimeoutError, createInstallGate: (options) => createInstallGate({ ...options, isMac: true }) },
  };
  const sandbox = {
    module: { exports: {} }, require: (name) => modules[name], AbortController,
    setTimeout: (fn) => timers.push(fn), setInterval: (fn) => timers.push(fn),
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/updater'), 'utf8'), sandbox);
  const installs = [];
  const manual = sandbox.module.exports.initUpdater({
    mainWindow, requestQuitAndInstall: (updater) => installs.push(updater), log() {},
  });
  return { manual, scheduled: timers[1], updater, nativeUpdater, sheets, installs };
}

test('a manual check joins a scheduled check and displays the installed version once', async () => {
  const { manual, scheduled, updater, sheets } = fixture();
  const lookup = Promise.withResolvers();
  let checks = 0;
  updater.checkForUpdates = () => { checks++; return lookup.promise; };
  const done = scheduled();
  assert.equal(sheets.length, 0);
  await manual();
  await manual();
  assert.deepEqual(sheets.map((s) => s.message), ['Checking for updates…']);
  lookup.resolve({ isUpdateAvailable: false });
  await tick();
  assert.equal(checks, 1);
  assert.equal(sheets[0].signal.aborted, true);
  assert.equal(sheets[1].message, 'Protovibe 1.0.0 is up to date.');
  sheets[1].answer(0);
  await done;
  await scheduled();
  assert.equal(sheets.length, 2);
});

test('join a download, hide its sheet, defer a verified update, then restart from the menu', async () => {
  const { manual, scheduled, updater, nativeUpdater, sheets, installs } = fixture();
  let checks = 0;
  updater.checkForUpdates = async () => { checks++; return available('2.0.0'); };
  updater.downloadUpdate = async () => [];
  const done = scheduled();
  await tick();
  await manual();
  assert.match(sheets[0].message, /Downloading Protovibe 2\.0\.0/);
  sheets[0].answer(0);
  await tick();
  updater.emit('update-downloaded');
  await tick();
  assert.equal(sheets.length, 1);
  await manual();
  assert.match(sheets[1].message, /Verifying/);
  assert.equal(installs.length, 0);
  nativeUpdater.emit('update-downloaded');
  await tick();
  await manual();
  assert.equal(sheets.length, 3);
  assert.equal(sheets[1].signal.aborted, true);
  assert.deepEqual(Array.from(sheets[2].buttons), ['Restart now', 'Later']);
  sheets[2].answer(1);
  await done;
  assert.equal(installs.length, 0);

  const restart = manual();
  assert.equal(sheets[3].message, sheets[2].message);
  assert.equal(checks, 1);
  sheets[3].answer(0);
  await restart;
  assert.deepEqual(installs, [updater]);
});

test('manual failures allow retry and background lookup failures stay quiet', async () => {
  const { manual, scheduled, updater, sheets } = fixture();
  updater.checkForUpdates = async () => { throw new Error('Offline'); };
  await scheduled();
  assert.equal(sheets.length, 0);
  const done = manual();
  await tick();
  assert.equal(sheets[1].detail, 'Offline');
  updater.checkForUpdates = async () => ({ isUpdateAvailable: false });
  sheets[1].answer(0);
  await tick();
  assert.equal(sheets[3].message, 'Protovibe 1.0.0 is up to date.');
  sheets[3].answer(0);
  await done;
});

test('a newer download needs its own native verification after Later', async () => {
  const { scheduled, updater, nativeUpdater, sheets, installs } = fixture();
  updater.checkForUpdates = async () => available('2.0.0');
  updater.downloadUpdate = async () => { updater.emit('update-downloaded'); };
  const first = scheduled();
  await tick();
  nativeUpdater.emit('update-downloaded');
  await tick();
  sheets[0].answer(1);
  await first;

  updater.checkForUpdates = async () => available('3.0.0');
  const next = scheduled();
  await tick();
  assert.equal(sheets.length, 1);
  nativeUpdater.emit('error', new Error('Invalid signature'));
  await tick();
  assert.match(sheets[1].message, /3\.0\.0 was downloaded but could not be installed/);
  assert.equal(sheets[1].detail, 'Invalid signature');
  sheets[1].answer(1);
  await next;
  assert.equal(installs.length, 0);
});

test('retry after a verification timeout rejoins the original transfer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manual, updater, nativeUpdater, sheets, installs } = fixture();
  const transfer = Promise.withResolvers();
  let downloads = 0;
  updater.checkForUpdates = async () => available('2.0.0');
  updater.downloadUpdate = () => {
    downloads++;
    updater.emit('update-downloaded');
    return transfer.promise;
  };
  const done = manual();
  await tick();
  t.mock.timers.tick(180_000);
  await tick();
  assert.match(sheets.at(-1).detail, /did not pick up/);
  sheets.at(-1).answer(0); // Try again before Squirrel finishes.
  await tick();
  assert.match(sheets.at(-1).message, /Verifying Protovibe 2/);
  assert.equal(downloads, 1);
  transfer.resolve([]);
  nativeUpdater.emit('update-downloaded');
  await tick();
  assert.match(sheets.at(-1).message, /2\.0\.0 is ready to install/);
  sheets.at(-1).answer(0);
  await done;
  assert.deepEqual(installs, [updater]);
});

test('a late native completion cannot authorize a newer version after timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { scheduled, updater, nativeUpdater, sheets } = fixture();
  let version = '2.0.0';
  const downloads = [];
  updater.checkForUpdates = async () => available(version);
  updater.downloadUpdate = async () => {
    downloads.push(version);
    updater.emit('update-downloaded');
  };
  const first = scheduled();
  await tick();
  t.mock.timers.tick(180_000);
  await tick();
  assert.match(sheets.at(-1).detail, /did not pick up/);
  sheets.at(-1).answer(1);
  await first;

  version = '3.0.0';
  const next = scheduled();
  await tick();
  assert.deepEqual(downloads, ['2.0.0']);
  nativeUpdater.emit('update-downloaded'); // The timed-out version finished.
  await tick();
  assert.deepEqual(downloads, ['2.0.0', '3.0.0']);
  assert.equal(sheets.length, 1);
  nativeUpdater.emit('update-downloaded');
  await tick();
  assert.match(sheets.at(-1).message, /3\.0\.0 is ready to install/);
  sheets.at(-1).answer(1);
  await next;
});
