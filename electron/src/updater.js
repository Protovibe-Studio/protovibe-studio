const { app, dialog, shell, autoUpdater: nativeUpdater } = require('electron');
const { createInstallGate, InstallTimeoutError } = require('./install-gate');

const CHECK_INTERVAL = 2 * 60 * 60 * 1000;
const INSTALL_READY_TIMEOUT = 3 * 60 * 1000;
const RELEASES_URL = 'https://github.com/Protovibe-Studio/protovibe-studio/releases/latest';

function initUpdater({ mainWindow, requestQuitAndInstall, log }) {
  if (!app.isPackaged) return;
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (err) {
    log(`updater unavailable: ${err.message}`);
    return;
  }
  autoUpdater.logger = { info: log, warn: log, error: log, debug: () => {} };
  // Both entry points download automatically, unless this version is already staged.
  autoUpdater.autoDownload = false;
  autoUpdater.on('error', (err) => log(`updater error: ${err.message}`));

  const gate = createInstallGate({ nativeUpdater, log });
  const reportedFailures = new Set();
  let busy = false;
  let readyVersion = null;
  let pendingVerification = null;
  let verifyingVersion = null;
  let status = null;
  let progress = null;

  function showSheet(options) {
    if (mainWindow.isDestroyed()) return Promise.resolve({ response: options.cancelId });
    return dialog.showMessageBox(mainWindow, { type: 'info', title: 'Protovibe update', ...options });
  }

  function showProgress() {
    if (!status || progress || mainWindow.isDestroyed()) return;
    const controller = new AbortController();
    progress = controller;
    showSheet({ message: status, buttons: ['Hide'], cancelId: 0, signal: controller.signal })
      .catch((err) => log(`update progress sheet failed: ${err.message}`))
      .finally(() => {
        if (progress === controller) progress = null;
      });
  }

  function setStatus(message) {
    status = message;
    if (!progress) return;
    progress.abort();
    progress = null;
    if (message) showProgress();
  }

  async function verifyPendingDownload() {
    const { version, transfer } = pendingVerification;
    verifyingVersion = version;
    setStatus(`Verifying Protovibe ${version}…`);
    try {
      await Promise.all([transfer, gate.whenInstallable(INSTALL_READY_TIMEOUT)]);
      readyVersion = version;
      pendingVerification = null;
    } catch (err) {
      // A timeout ends this UI wait. Squirrel may still finish the same transfer.
      if (!(err instanceof InstallTimeoutError)) pendingVerification = null;
      throw err;
    }
  }

  async function download(version, cancellationToken) {
    readyVersion = null;
    verifyingVersion = null;
    setStatus(`Downloading Protovibe ${version}…`);
    gate.reset();
    const zip = Promise.withResolvers();
    autoUpdater.once('update-downloaded', zip.resolve);
    try {
      const transfer = autoUpdater.downloadUpdate(cancellationToken);
      transfer.catch(zip.reject);
      await zip.promise;
      pendingVerification = { version, transfer };
    } finally {
      autoUpdater.removeListener('update-downloaded', zip.resolve);
    }
    await verifyPendingDownload();
  }

  async function check(manual = false) {
    if (busy) {
      if (manual) showProgress();
      return;
    }
    busy = true;
    verifyingVersion = null;
    let retry = false;
    let restart = false;
    let failureMessage = 'Protovibe could not check for updates.';
    try {
      if (!manual || !readyVersion) {
        setStatus('Checking for updates…');
        if (manual) showProgress();
        const result = await autoUpdater.checkForUpdates();
        if (!result) throw new Error('The updater is unavailable.');
        if (!result.isUpdateAvailable) {
          readyVersion = null;
          const visible = !!progress;
          setStatus(null);
          if (visible) await showSheet({ message: `Protovibe ${app.getVersion()} is up to date.`, buttons: ['OK'] });
          return;
        }
        const { version } = result.updateInfo;
        // Native completion events are unversioned. Finish the old attempt
        // before resetting the gate, even when the feed now offers a newer zip.
        if (pendingVerification) await verifyPendingDownload();
        if (version !== readyVersion) {
          failureMessage = `Protovibe ${version} could not be downloaded.`;
          await download(version, result.cancellationToken);
        }
      }
      setStatus(null);
      const { response } = await showSheet({
        message: `Protovibe ${readyVersion} is ready to install.`,
        detail: 'Restart to apply the update. Running project servers will be stopped.',
        buttons: ['Restart now', 'Later'],
        defaultId: 0, cancelId: 1,
      });
      restart = response === 0;
    } catch (err) {
      const visible = !!progress;
      setStatus(null);
      log(`update failed: ${err.message}`);
      // Background install failures are reported once per version. A person
      // explicitly checking for an update always gets the result.
      if (!visible && (!verifyingVersion || reportedFailures.has(verifyingVersion))) return;
      if (verifyingVersion) {
        reportedFailures.add(verifyingVersion);
        failureMessage = `Protovibe ${verifyingVersion} was downloaded but could not be installed.`;
      }
      const buttons = ['Open releases page', 'Close'];
      if (visible) buttons.unshift('Try again');
      const { response } = await showSheet({
        type: 'warning', message: failureMessage, detail: err.message,
        buttons, cancelId: buttons.length - 1,
      });
      retry = buttons[response] === 'Try again';
      if (buttons[response] === 'Open releases page') await shell.openExternal(RELEASES_URL);
    } finally {
      busy = restart;
      setStatus(null);
    }
    if (restart) return requestQuitAndInstall(autoUpdater);
    if (retry) return check(true);
  }

  setTimeout(check, 10_000);
  setInterval(check, CHECK_INTERVAL);
  return () => check(true);
}

module.exports = { initUpdater };
