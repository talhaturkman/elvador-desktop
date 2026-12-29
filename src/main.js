const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const earlyLogDirectory = path.join(process.env.APPDATA || process.cwd(), 'Elvador');
const earlyLogFilePath = path.join(earlyLogDirectory, 'desktop.log');
const notificationTraceFilePath = path.join(earlyLogDirectory, 'desktop-notification-trace.log');
const startupStatePath = path.join(earlyLogDirectory, 'desktop-startup-state.json');
const STARTUP_AUTO_SAFE_MODE_WINDOW_MS = 10 * 60 * 1000;
const MAX_DESKTOP_LOG_BYTES = 2 * 1024 * 1024;
const MAX_DESKTOP_LOG_ENTRY_BYTES = 16 * 1024;
const desktopLogSizes = new Map();
const desktopLogHeartbeats = new Map();
const DESKTOP_LOG_HEARTBEAT_MS = 15 * 60 * 1000;

// 2026-09-30: Bound both diagnostic files; an unlimited desktop.log reached 96.7 MB and froze the log viewer.
function appendBoundedDesktopLog(filePath, entry) {
  if (!desktopLogSizes.has(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    desktopLogSizes.set(filePath, fs.existsSync(filePath) ? fs.statSync(filePath).size : 0);
  }

  let output = Buffer.from(`${entry}\n`, 'utf8');
  if (output.length > MAX_DESKTOP_LOG_ENTRY_BYTES) {
    output = Buffer.from(`${JSON.stringify({ at: new Date().toISOString(), event: 'oversized_log_entry_omitted', bytes: output.length })}\n`);
  }

  const currentSize = desktopLogSizes.get(filePath);
  if (currentSize + output.length > MAX_DESKTOP_LOG_BYTES) {
    const oldestArchive = `${filePath}.2`;
    const latestArchive = `${filePath}.1`;
    if (fs.existsSync(oldestArchive)) fs.unlinkSync(oldestArchive);
    if (fs.existsSync(latestArchive)) fs.renameSync(latestArchive, oldestArchive);

    if (currentSize > MAX_DESKTOP_LOG_BYTES) {
      const descriptor = fs.openSync(filePath, 'r');
      try {
        const tail = Buffer.alloc(MAX_DESKTOP_LOG_BYTES);
        const bytesRead = fs.readSync(descriptor, tail, 0, tail.length, currentSize - tail.length);
        const firstNewline = tail.indexOf(10);
        fs.writeFileSync(latestArchive, tail.subarray(firstNewline < 0 ? bytesRead : firstNewline + 1, bytesRead));
      } finally {
        fs.closeSync(descriptor);
      }
      fs.truncateSync(filePath, 0);
    } else if (fs.existsSync(filePath)) {
      fs.renameSync(filePath, latestArchive);
    }
    desktopLogSizes.set(filePath, 0);
  }

  fs.appendFileSync(filePath, output);
  desktopLogSizes.set(filePath, desktopLogSizes.get(filePath) + output.length);
}

function readEarlyStartupState() {
  try {
    return JSON.parse(fs.readFileSync(startupStatePath, 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeEarlyStartupState(nextState = {}) {
  try {
    fs.mkdirSync(path.dirname(startupStatePath), { recursive: true });
    fs.writeFileSync(startupStatePath, JSON.stringify(nextState, null, 2), 'utf8');
  } catch (_) {
    // Startup recovery state must never break app startup.
  }
}

function isRecentStartingState(state) {
  if (!state || state.status !== 'starting' || !state.startedAt) {
    return false;
  }

  const startedAt = Date.parse(state.startedAt);
  return Number.isFinite(startedAt) && Date.now() - startedAt < STARTUP_AUTO_SAFE_MODE_WINDOW_MS;
}

const previousStartupState = readEarlyStartupState();
const GPU_SAFE_MODE_REQUESTED =
  process.argv.includes('--elvador-gpu-safe-mode') ||
  process.env.ELVADOR_GPU_SAFE_MODE === 'true';
const GPU_SAFE_MODE_PERSISTED =
  previousStartupState?.persistGpuSafeMode === true;
const GPU_SAFE_MODE_AUTO_FALLBACK =
  !GPU_SAFE_MODE_REQUESTED &&
  !GPU_SAFE_MODE_PERSISTED &&
  previousStartupState?.gpuSafeModeEnabled !== true &&
  isRecentStartingState(previousStartupState);
const GPU_SAFE_MODE_ENABLED =
  GPU_SAFE_MODE_REQUESTED ||
  GPU_SAFE_MODE_PERSISTED ||
  GPU_SAFE_MODE_AUTO_FALLBACK;

writeEarlyStartupState({
  status: 'starting',
  startedAt: new Date().toISOString(),
  pid: process.pid,
  execPath: process.execPath,
  launchFlags: process.argv.slice(1).filter((arg) => String(arg || '').startsWith('--')),
  gpuSafeModeEnabled: GPU_SAFE_MODE_ENABLED,
  gpuSafeModeRequested: GPU_SAFE_MODE_REQUESTED,
  gpuSafeModePersisted: GPU_SAFE_MODE_PERSISTED,
  gpuSafeModeAutoFallback: GPU_SAFE_MODE_AUTO_FALLBACK,
  persistGpuSafeMode: GPU_SAFE_MODE_PERSISTED,
  previousStatus: previousStartupState?.status || null,
  previousStartedAt: previousStartupState?.startedAt || null,
  previousUpdatedAt: previousStartupState?.updatedAt || null
});

const { app: earlyApp } = require('electron');
// The desktop shell only hosts the web panel and native overlays. Keeping GPU
// acceleration disabled prevents virtualized and legacy Windows GPUs from
// creating a Chromium shared context during startup.
earlyApp.disableHardwareAcceleration();
earlyApp.commandLine.appendSwitch('disable-gpu');
earlyApp.commandLine.appendSwitch('disable-gpu-compositing');
earlyApp.commandLine.appendSwitch('disable-gpu-sandbox');
earlyApp.commandLine.appendSwitch('disable-software-rasterizer');
earlyApp.commandLine.appendSwitch('use-gl', 'swiftshader');
earlyApp.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

function writeEarlyDesktopLog(message, details = null) {
  try {
    const detailText = details
      ? ` ${typeof details === 'string' ? details : JSON.stringify(details)}`
      : '';
    appendBoundedDesktopLog(earlyLogFilePath, `[${new Date().toISOString()}] ${message}${detailText}`);
  } catch (_) {
    // Logging must never break app startup.
  }
}

writeEarlyDesktopLog('main file entered', {
  argv: process.argv,
  execPath: process.execPath,
  cwd: process.cwd(),
  gpuSafeModeEnabled: GPU_SAFE_MODE_ENABLED,
  gpuSafeModeRequested: GPU_SAFE_MODE_REQUESTED,
  gpuSafeModePersisted: GPU_SAFE_MODE_PERSISTED,
  gpuSafeModeAutoFallback: GPU_SAFE_MODE_AUTO_FALLBACK,
  previousStartupStatus: previousStartupState?.status || null
});

const http = require('http');
const https = require('https');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  globalShortcut,
  ipcMain,
  nativeImage,
  safeStorage,
  screen,
  shell
} = require('electron');
const isStoreUpdaterSmokeTest = process.env.ELVADOR_STORE_UPDATER_SMOKE_TEST === 'true';
// Store packages are updated by Microsoft Store. Keep electron-updater unloaded there so it cannot download or launch an external installer.
const IS_MICROSOFT_STORE_BUILD = process.windowsStore === true
  || process.env.ELVADOR_DISTRIBUTION_CHANNEL === 'microsoft-store'
  || isStoreUpdaterSmokeTest;
const autoUpdater = IS_MICROSOFT_STORE_BUILD
  ? null
  : require('electron-updater').autoUpdater;
const { getDesktopConfig } = require('./config');
const { createNativeNotificationService } = require('./nativeNotifications');
const { createNativeNotificationSoundService } = require('./nativeNotificationSound');
const { getRecordingHeadphones } = require('./windowsRecordingHeadphones');
const { createDesktopPendingPoller } = require('./desktopPendingPoller');
const { createOfflineApiCache } = require('./offlineApiCache');
const { createOfflineOutboxStore } = require('./offlineOutboxStore');
const { createOfflineOutboxSync } = require('./offlineOutboxSync');
const { applyOfflineWrite, replayOutboxOnCache } = require('./offlineOptimisticMutator');
const { createOfflinePrefetcher } = require('./offlinePrefetcher');
const { createWebDeployMonitor } = require('./webDeployMonitor');

if (!app.isPackaged) {
  process.env.ELVADOR_ADMIN_URL = process.env.ELVADOR_ADMIN_URL || 'http://127.0.0.1:3000/admin';
  process.env.ELVADOR_API_BASE_URL = process.env.ELVADOR_API_BASE_URL || 'http://127.0.0.1:5002';
}

if (isStoreUpdaterSmokeTest) {
  // Keep the CI smoke process isolated from a developer's installed Elvador profile and single-instance lock.
  app.setPath('userData', path.join(process.env.TEMP || process.cwd(), `elvador-store-smoke-${process.pid}`));
}

const config = getDesktopConfig();
// 2026-12-08: Admin access starts on chat.elvador.com and redirects to
// panel.elvador.com; keep both trusted so the offline bridge can recover.
const trustedAdminOrigins = new Set([
  new URL(config.adminUrl).origin,
  ...(Array.isArray(config.trustedAdminOrigins) ? config.trustedAdminOrigins : [])
]);
const gotSingleInstanceLock = isStoreUpdaterSmokeTest || app.requestSingleInstanceLock();
const logDirectory = earlyLogDirectory;
const logFilePath = earlyLogFilePath;
const DESKTOP_ONBOARDING_URL = 'elvador-desktop://onboarding';
// 2026-10-11: Poll installer releases hourly to avoid repeated unchanged-version checks between updates.
const AUTO_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

let mainWindow = null;
let tray = null;
let notificationService = null;
let notificationSoundService = null;
let pendingPoller = null;
let offlineApiCache = null;
let offlineOutboxStore = null;
let offlineOutboxSync = null;
let offlinePrefetcher = null;
let webDeployMonitor = null;
let manualOfflineSimulation = false;
let activeSessionBrand = '';
let lastAdminSession = null;
let isQuitting = false;
let webDeployReloadInProgress = false;
let lastLoadError = null;
let panelLoadHttpError = null;
let panelNavigationInProgress = false;
let lastLoadedUrl = config.adminUrl;
let lastNotificationState = { activeCount: 0, activeIds: [] };
let desktopSettings = {};
let developerShortcutState = {};
let lastDevToolsRequestAt = null;
let startupStableTimer = null;
let developmentSourceWatcher = null;
let developmentReloadTimer = null;
let updatePromptState = {
  open: false,
  promptedVersion: null,
  dismissedVersion: null
};

function writeDesktopLog(message, details = null) {
  try {
    let heartbeatKey = null;
    let heartbeatValue = '';
    if (message === 'pending poll' && details?.trigger === 'none') {
      heartbeatKey = message;
      heartbeatValue = JSON.stringify(details);
    } else if (message === 'web_deploy_monitor' && details?.details?.reason === 'scheduled') {
      if (details.event === 'check_started') return;
      if (details.event === 'version_unchanged') {
        heartbeatKey = message;
        heartbeatValue = details.details.buildId;
      }
    } else if (message === 'updater:info') {
      if (String(details) === 'Checking for update') return;
      if (String(details).includes(' is not available (latest version:')) {
        heartbeatKey = message;
        heartbeatValue = String(details);
      }
    } else if (message === 'offline reachability check') {
      heartbeatKey = message;
      heartbeatValue = JSON.stringify({
        online: Boolean(details?.online),
        targetOrigin: details?.targetOrigin || ''
      });
    }
    if (heartbeatKey) {
      const previous = desktopLogHeartbeats.get(heartbeatKey);
      const now = Date.now();
      if (previous?.value === heartbeatValue && now - previous.at < DESKTOP_LOG_HEARTBEAT_MS) return;
      desktopLogHeartbeats.set(heartbeatKey, { value: heartbeatValue, at: now });
    }
    const detailText = details
      ? ` ${typeof details === 'string' ? details : JSON.stringify(details)}`
      : '';
    appendBoundedDesktopLog(logFilePath, `[${new Date().toISOString()}] ${message}${detailText}`);
  } catch (_) {
    // Logging must never break app startup.
  }
}

// 2026-08-21: Added a local-only notification trace so duplicate/reminder reports can be
// correlated across the panel bridge, native poller, overlay and window focus without F12.
function writeNotificationTrace(event, details = {}) {
  try {
    const entry = {
      at: new Date().toISOString(),
      pid: process.pid,
      event,
      ...details
    };
    appendBoundedDesktopLog(notificationTraceFilePath, JSON.stringify(entry));
    writeDesktopLog('notification_trace', entry);
  } catch (_) {
    // Observation logging must never interrupt native notification delivery.
  }
}

function collectSourceSignatures(directoryPath, map = new Map()) {
  const entries = fs.readdirSync(directoryPath, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      collectSourceSignatures(entryPath, map);
    } else if (entry.isFile()) {
      try {
        const stat = fs.statSync(entryPath);
        map.set(entryPath, `${stat.mtimeMs}:${stat.size}`);
      } catch (_) {
        // Ignore transient unreadable files during dev snapshot.
      }
    }
  }
  return map;
}

function startDevelopmentSourceWatcher() {
  if (app.isPackaged || developmentSourceWatcher) {
    return;
  }

  try {
    const sourceDirectory = path.join(__dirname);
    const knownFileStats = collectSourceSignatures(sourceDirectory);
    developmentSourceWatcher = fs.watch(sourceDirectory, { recursive: true }, (_eventType, filename) => {
      if (!filename || isQuitting) {
        return;
      }

      const fullPath = path.join(sourceDirectory, filename);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) {
          return;
        }
        const nextSignature = `${stat.mtimeMs}:${stat.size}`;
        if (knownFileStats.get(fullPath) === nextSignature) {
          // 2026-11-23: Windows fs.watch emits metadata/access notifications when Node
          // requires a file (e.g. offlinePmsPreload.js), which previously relaunched the app.
          return;
        }
        knownFileStats.set(fullPath, nextSignature);
      } catch (statError) {
        if (statError?.code === 'ENOENT') {
          if (!knownFileStats.has(fullPath)) {
            return;
          }
          knownFileStats.delete(fullPath);
        }
      }

      clearTimeout(developmentReloadTimer);
      developmentReloadTimer = setTimeout(() => {
        if (isQuitting) {
          return;
        }

        writeDesktopLog('development source changed, restarting', { filename });
        app.relaunch();
        app.exit(0);
      }, 300);
    });
    writeDesktopLog('development source watcher started', { sourceDirectory });
  } catch (error) {
    writeDesktopLog('development source watcher failed', { message: error?.message });
  }
}
function emitWebDeployBrowserLog(event, details = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  if (details.reason === 'scheduled' && (event === 'check_started' || event === 'version_unchanged')) {
    return;
  }

  const payload = {
    event,
    at: new Date().toISOString(),
    ...details
  };
  const script = `(function () {
    try {
      const entry = ${JSON.stringify(payload)};
      const previous = Array.isArray(window.__elvadorWebDeployDiagnostics)
        ? window.__elvadorWebDeployDiagnostics
        : [];
      previous.push(entry);
      window.__elvadorWebDeployDiagnostics = previous.slice(-40);
      console.info('[WEB_DEPLOY]', entry);
    } catch (_) {}
  })();`;

  mainWindow.webContents.executeJavaScript(script).catch(() => {});
}

async function reloadPanelForWebDeploy({ previousBuildId, buildId, generatedAt, endpointUrl }) {
  if (!mainWindow || mainWindow.isDestroyed() || !isWindowOnTrustedAdminOrigin()) {
    const result = {
      reloaded: true,
      skipped: true,
      reason: 'panel_not_loaded'
    };
    writeDesktopLog('web_deploy_reload_skipped', {
      ...result,
      previousBuildId,
      buildId,
      endpointUrl
    });
    return result;
  }

  if (webDeployReloadInProgress) {
    return {
      reloaded: false,
      reason: 'reload_already_in_progress'
    };
  }

  const webContents = mainWindow.webContents;
  const reloadTrace = {
    event: 'reload_requested',
    at: new Date().toISOString(),
    previousBuildId,
    buildId,
    generatedAt: generatedAt || null,
    endpointUrl,
    url: webContents.getURL()
  };
  const setReloadTraceScript = `(function () {
    try {
      const trace = ${JSON.stringify(reloadTrace)};
      sessionStorage.setItem('__elvadorDesktopWebDeployReload', JSON.stringify(trace));
      console.info('[WEB_DEPLOY]', trace);
    } catch (_) {}
  })();`;

  webDeployReloadInProgress = true;
  writeDesktopLog('web_deploy_reload_requested', reloadTrace);
  emitWebDeployBrowserLog('reload_requested', reloadTrace);

  try {
    await webContents.executeJavaScript(setReloadTraceScript);
  } catch (error) {
    writeDesktopLog('web_deploy_reload_trace_write_failed', {
      message: error?.message || String(error),
      buildId
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timeout = null;

    const finish = (reloaded, reason, extra = {}) => {
      if (settled) {
        return;
      }
      settled = true;
      webDeployReloadInProgress = false;
      if (timeout) {
        clearTimeout(timeout);
      }
      webContents.removeListener('did-finish-load', onFinishLoad);
      webContents.removeListener('did-fail-load', onFailLoad);

      const result = {
        reloaded,
        reason,
        ...extra
      };
      writeDesktopLog('web_deploy_reload_finished', {
        ...result,
        previousBuildId,
        buildId,
        url: webContents.getURL()
      });
      emitWebDeployBrowserLog('reload_finished', {
        ...result,
        previousBuildId,
        buildId
      });
      resolve(result);
    };

    const onFinishLoad = () => {
      if (panelLoadHttpError) {
        finish(false, 'http_error', { statusCode: panelLoadHttpError.statusCode });
      } else {
        finish(true, 'did_finish_load');
      }
    };
    const onFailLoad = (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
      if (isMainFrame && errorCode !== -3) {
        finish(false, 'did_fail_load', {
          errorCode,
          errorDescription,
          validatedUrl
        });
      }
    };

    webContents.once('did-finish-load', onFinishLoad);
    webContents.on('did-fail-load', onFailLoad);
    timeout = setTimeout(() => {
      finish(false, 'reload_timeout');
    }, 30000);

    try {
      webContents.reloadIgnoringCache();
    } catch (error) {
      finish(false, 'reload_throw', {
        message: error?.message || String(error)
      });
    }
  });
}

function markStartupState(status, details = {}) {
  writeEarlyStartupState({
    status,
    updatedAt: new Date().toISOString(),
    pid: process.pid,
    version: app?.isReady?.() ? app.getVersion() : undefined,
    gpuSafeModeEnabled: GPU_SAFE_MODE_ENABLED,
    gpuSafeModeRequested: GPU_SAFE_MODE_REQUESTED,
    gpuSafeModePersisted: GPU_SAFE_MODE_PERSISTED,
    gpuSafeModeAutoFallback: GPU_SAFE_MODE_AUTO_FALLBACK,
    persistGpuSafeMode: GPU_SAFE_MODE_PERSISTED || GPU_SAFE_MODE_AUTO_FALLBACK,
    ...details
  });
}

function redactUrlToken(value) {
  const text = String(value || '');
  if (!text) {
    return '';
  }
  return text.replace(/(\/admin-access\/)[^/?#\s]+/i, '$1[redacted]');
}

function getCurrentMainWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return {
      exists: false
    };
  }

  const bounds = mainWindow.getBounds();
  const webContents = mainWindow.webContents;
  return {
    exists: true,
    visible: mainWindow.isVisible(),
    minimized: mainWindow.isMinimized(),
    focused: mainWindow.isFocused(),
    bounds,
    url: redactUrlToken(webContents.getURL()),
    devToolsOpened: webContents.isDevToolsOpened(),
    devToolsWindow: getDevToolsWindowState(webContents),
    crashed: typeof webContents.isCrashed === 'function' ? webContents.isCrashed() : false
  };
}

function buildDiagnosticsReport() {
  const pollerState = pendingPoller?.getState() || null;
  const notificationState = notificationService?.getState() || lastNotificationState;
  const soundState = notificationSoundService?.getState?.() || null;
  const settingsPath = app.isReady() ? getDesktopSettingsPath() : '';

  return {
    generatedAt: new Date().toISOString(),
    version: app.getVersion(),
    packaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch,
    gpuSafeModeEnabled: GPU_SAFE_MODE_ENABLED,
    gpuSafeModeRequested: GPU_SAFE_MODE_REQUESTED,
    gpuSafeModePersisted: GPU_SAFE_MODE_PERSISTED,
    gpuSafeModeAutoFallback: GPU_SAFE_MODE_AUTO_FALLBACK,
    startupStatePath,
    previousStartupState,
    execPath: process.execPath,
    cwd: process.cwd(),
    resourcesPath: process.resourcesPath || '',
    userData: app.isReady() ? app.getPath('userData') : '',
    appData: process.env.APPDATA || '',
    argv: process.argv,
    adminUrl: config.adminUrl,
    apiBaseUrl: config.apiBaseUrl,
    startupUrl: redactUrlToken(getStartupUrl()),
    lastLoadedUrl: redactUrlToken(lastLoadedUrl),
    lastLoadError,
    mainWindow: getCurrentMainWindowState(),
    notificationState,
    soundState,
    pendingPollerState: pollerState,
    webDeployMonitorState: webDeployMonitor?.getState() || null,
    webDeployReloadInProgress,
    developerShortcutState,
    lastDevToolsRequestAt,
    logFilePath,
    notificationTraceFilePath,
    settingsPath,
    settingsFileExists: settingsPath ? fs.existsSync(settingsPath) : false
  };
}

function writeDiagnosticsReport() {
  const reportPath = path.join(app.getPath('userData'), 'desktop-diagnostics.txt');
  const report = buildDiagnosticsReport();
  const text = [
    'Elvador Desktop Diagnostics',
    JSON.stringify(report, null, 2)
  ].join('\n\n');

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, text, 'utf8');
  writeDesktopLog('diagnostics_report_write', { reportPath });
  return reportPath;
}

function openDiagnosticsReport() {
  try {
    const reportPath = writeDiagnosticsReport();
    shell.openPath(reportPath).then((errorMessage) => {
      if (errorMessage) {
        writeDesktopLog('diagnostics_report_open_error', { message: errorMessage });
        shell.showItemInFolder(reportPath);
      }
    });
    return reportPath;
  } catch (error) {
    writeDesktopLog('diagnostics_report_error', { message: error?.message });
    return null;
  }
}

// 2026-09-30: Open a bounded snapshot instead of a growing live log that stalled the user's editor.
function openDesktopLogSnapshot(sourcePath, snapshotName) {
  try {
    fs.mkdirSync(logDirectory, { recursive: true });
    const snapshotPath = path.join(logDirectory, snapshotName);
    let tail = Buffer.alloc(0);
    if (fs.existsSync(sourcePath)) {
      const descriptor = fs.openSync(sourcePath, 'r');
      try {
        const size = fs.fstatSync(descriptor).size;
        const start = Math.max(0, size - 256 * 1024);
        const buffer = Buffer.alloc(size - start);
        const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, start);
        const firstNewline = start > 0 ? buffer.indexOf(10) : -1;
        tail = buffer.subarray(start > 0 ? (firstNewline < 0 ? bytesRead : firstNewline + 1) : 0, bytesRead);
      } finally {
        fs.closeSync(descriptor);
      }
    }
    fs.writeFileSync(snapshotPath, tail);
    shell.openPath(snapshotPath).then((errorMessage) => {
      if (errorMessage) {
        writeDesktopLog('desktop_log_open_error', { message: errorMessage });
        shell.showItemInFolder(snapshotPath);
      }
    });
  } catch (error) {
    writeDesktopLog('desktop_log_open_error', { message: error?.message });
  }
}

function openDesktopLogFile() {
  openDesktopLogSnapshot(logFilePath, 'desktop-recent.log');
}

function openNotificationTraceLogFile() {
  openDesktopLogSnapshot(notificationTraceFilePath, 'desktop-notification-recent.log');
}

function playSoundTest(source = 'manual-sound-test') {
  const result = notificationSoundService?.playNotificationSound({
    source,
    previewDurationMs: 7000,
    profile: 'medium'
  }) || {
    played: false,
    reason: 'sound_service_unavailable'
  };

  writeDesktopLog('notification_sound_test', result);
  return result;
}

writeDesktopLog('main module loaded', {
  argv: process.argv,
  execPath: process.execPath,
  cwd: process.cwd()
});

process.on('uncaughtException', (error) => {
  writeDesktopLog('uncaughtException', {
    message: error?.message,
    stack: error?.stack
  });
});

process.on('unhandledRejection', (error) => {
  writeDesktopLog('unhandledRejection', {
    message: error?.message || String(error),
    stack: error?.stack
  });
});

function getAppIconPath() {
  const packagedIconPath = path.join(process.resourcesPath || '', 'taskbar-icon.ico');
  const repoIconPath = path.join(__dirname, '..', 'assets', 'taskbar-icon.ico');
  const fallbackPath = path.join(__dirname, '..', 'assets', 'taskbar-icon.png');
  if (app.isPackaged) {
    return fs.existsSync(packagedIconPath) ? packagedIconPath : path.join(process.resourcesPath || '', 'taskbar-icon.png');
  }
  return fs.existsSync(repoIconPath) ? repoIconPath : fallbackPath;
}

function getNotificationIconDataUrl(filename) {
  const iconPath = path.join(__dirname, '..', 'assets', 'notification-icons', filename);
  try {
    return `data:image/svg+xml;base64,${fs.readFileSync(iconPath).toString('base64')}`;
  } catch (error) {
    writeDesktopLog('notification icon asset unavailable', { filename, message: error?.message });
    return '';
  }
}

function getDesktopSettingsPath() {
  return path.join(app.getPath('userData'), 'desktop-settings.json');
}

function readDesktopSettings() {
  try {
    const rawValue = fs.readFileSync(getDesktopSettingsPath(), 'utf8');
    const parsed = JSON.parse(rawValue);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writeDesktopSettings(nextSettings = {}) {
  desktopSettings = {
    ...nextSettings,
    updatedAt: new Date().toISOString()
  };

  try {
    const settingsPath = getDesktopSettingsPath();
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(desktopSettings, null, 2));
  } catch (error) {
    writeDesktopLog('settings write failed', {
      message: error?.message
    });
  }

  refreshTrayMenu();
  return desktopSettings;
}

function extractAdminAccessToken(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) {
    return null;
  }

  const pathMatch = value.match(/\/admin-access\/([^/?#\s]+)/i);
  const encodedToken = pathMatch?.[1] || value;
  let token;
  try {
    token = decodeURIComponent(encodedToken);
  } catch (_) {
    return null;
  }

  // 2026-09-04: Admin QR tokens became authenticated admin.v2 values. The old
  // URL-safe-only parser rejected new links before the server could validate them.
  return /^admin\.v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/i.test(token)
    ? token
    : null;
}

function normalizeAdminAccessInput(rawValue) {
  const token = extractAdminAccessToken(rawValue);
  if (!token) {
    return null;
  }

  try {
    const baseUrl = new URL(config.adminUrl);
    return `${baseUrl.origin}/admin-access/${encodeURIComponent(token)}`;
  } catch (_) {
    return null;
  }
}

function getSavedAdminAccessUrl() {
  return normalizeAdminAccessInput(desktopSettings.adminAccessUrl);
}

function saveAdminAccessUrl(rawValue) {
  const adminAccessUrl = normalizeAdminAccessInput(rawValue);
  if (!adminAccessUrl) {
    return null;
  }

  writeDesktopSettings({
    ...desktopSettings,
    adminAccessUrl,
    adminAccessSavedAt: new Date().toISOString()
  });
  writeDesktopLog('admin access url saved', { adminAccessUrl: redactUrlToken(adminAccessUrl) });
  return adminAccessUrl;
}

function clearAdminAccessUrl() {
  const { adminAccessUrl: _adminAccessUrl, adminAccessSavedAt: _adminAccessSavedAt, ...rest } = desktopSettings;
  writeDesktopSettings(rest);
  writeDesktopLog('admin access url cleared');
}

function getStartupUrl() {
  const savedAdminAccessUrl = getSavedAdminAccessUrl();
  if (!savedAdminAccessUrl) {
    return DESKTOP_ONBOARDING_URL;
  }

  if (!app.isPackaged) {
    try {
      const savedUrl = new URL(savedAdminAccessUrl);
      // 2026-09-09: Source Electron previously opened the saved production
      // link, hiding local AdminPanel changes. Keep its access path but load it
      // through the configured local Vite origin in unpackaged development only.
      return new URL(`${savedUrl.pathname}${savedUrl.search}${savedUrl.hash}`, config.adminUrl).toString();
    } catch (_) {
      return config.adminUrl;
    }
  }

  return savedAdminAccessUrl;
}

function createTrayIcon(iconPath) {
  const image = nativeImage.createFromPath(iconPath);
  return image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 16, height: 16 });
}

function focusMainWindow() {
  if (!mainWindow) {
    createMainWindow(getStartupUrl());
    return;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  mainWindow.show();
  mainWindow.focus();
}

function isMainWindowActiveForNotifications() {
  return Boolean(
    mainWindow
    && !mainWindow.isDestroyed()
    && mainWindow.isVisible()
    && !mainWindow.isMinimized()
    && mainWindow.isFocused()
  );
}

function dismissNativeOverlaysForActivePanel(reason) {
  if (!isMainWindowActiveForNotifications()) {
    return;
  }

  const activeCount = notificationService?.getState().activeCount || 0;
  if (activeCount === 0) {
    return;
  }

  notificationService.clearAll();
  writeDesktopLog('native overlays cleared because panel is active', { reason, activeCount });
}

function getDevToolsWindow(webContents) {
  const devToolsWebContents = webContents?.devToolsWebContents;
  if (!devToolsWebContents || devToolsWebContents.isDestroyed()) {
    return null;
  }

  return BrowserWindow.fromWebContents(devToolsWebContents);
}

function getDevToolsWindowState(webContents) {
  const devToolsWebContents = webContents?.devToolsWebContents;
  const devToolsWindow = getDevToolsWindow(webContents);

  return {
    webContentsExists: !!devToolsWebContents && !devToolsWebContents.isDestroyed(),
    windowExists: !!devToolsWindow,
    visible: devToolsWindow ? devToolsWindow.isVisible() : false,
    minimized: devToolsWindow ? devToolsWindow.isMinimized() : false,
    focused: devToolsWindow ? devToolsWindow.isFocused() : false,
    bounds: devToolsWindow ? devToolsWindow.getBounds() : null,
    url: devToolsWebContents && !devToolsWebContents.isDestroyed() ? devToolsWebContents.getURL() : ''
  };
}

function getCenteredDevToolsBounds() {
  const display = mainWindow && !mainWindow.isDestroyed()
    ? screen.getDisplayMatching(mainWindow.getBounds())
    : screen.getPrimaryDisplay();
  const area = display.workArea;
  const width = Math.min(area.width, Math.max(720, Math.min(1120, Math.floor(area.width * 0.82))));
  const height = Math.min(area.height, Math.max(560, Math.min(820, Math.floor(area.height * 0.82))));

  return {
    x: area.x + Math.max(0, Math.floor((area.width - width) / 2)),
    y: area.y + Math.max(0, Math.floor((area.height - height) / 2)),
    width,
    height
  };
}

function focusDetachedDevTools(webContents) {
  const devToolsWindow = getDevToolsWindow(webContents);
  if (!devToolsWindow) {
    return {
      focused: false,
      reason: webContents?.devToolsWebContents ? 'devtools_window_unavailable' : 'devtools_webcontents_unavailable',
      state: getDevToolsWindowState(webContents)
    };
  }

  try {
    if (devToolsWindow.isMinimized()) {
      devToolsWindow.restore();
    }

    devToolsWindow.setBounds(getCenteredDevToolsBounds());
    devToolsWindow.show();
    devToolsWindow.focus();
    if (typeof devToolsWindow.moveTop === 'function') {
      devToolsWindow.moveTop();
    }

    return {
      focused: true,
      state: getDevToolsWindowState(webContents)
    };
  } catch (error) {
    return {
      focused: false,
      reason: 'devtools_focus_error',
      message: error?.message,
      state: getDevToolsWindowState(webContents)
    };
  }
}

function verifyMainDevToolsOpen(webContents) {
  if (!mainWindow || mainWindow.isDestroyed() || webContents.isDestroyed()) {
    writeDesktopLog('devtools_open_verify', { opened: false, reason: 'destroyed' });
    return;
  }

  const opened = webContents.isDevToolsOpened();
  const focusResult = opened ? focusDetachedDevTools(webContents) : null;
  writeDesktopLog('devtools_open_verify', {
    opened,
    focusResult,
    devToolsWindow: getDevToolsWindowState(webContents)
  });
  if (!opened || !focusResult?.focused) {
    openDiagnosticsReport();
  }
}

function openOrFocusMainDevTools() {
  lastDevToolsRequestAt = new Date().toISOString();
  focusMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) {
    writeDesktopLog('devtools_toggle_skip', { reason: 'main_window_unavailable' });
    openDiagnosticsReport();
    return;
  }

  const webContents = mainWindow.webContents;
  try {
    if (webContents.isDevToolsOpened()) {
      const focusResult = focusDetachedDevTools(webContents);
      if (focusResult.focused) {
        writeDesktopLog('devtools_focus', focusResult);
        return;
      }

      webContents.closeDevTools();
      writeDesktopLog('devtools_reopen_detached', focusResult);
    }

    webContents.once('devtools-opened', () => {
      const focusResult = focusDetachedDevTools(webContents);
      writeDesktopLog('devtools_opened_event', focusResult);
    });
    webContents.openDevTools({ mode: 'detach', activate: true });
    writeDesktopLog('devtools_toggle', {
      open: true,
      mode: 'detach',
      url: webContents.getURL()
    });
    setTimeout(() => verifyMainDevToolsOpen(webContents), 1200);
  } catch (error) {
    writeDesktopLog('devtools_toggle_error', { message: error?.message });
    openDiagnosticsReport();
  }
}

function closeMainDevTools() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  try {
    mainWindow.webContents.closeDevTools();
    writeDesktopLog('devtools_toggle', { open: false });
  } catch (error) {
    writeDesktopLog('devtools_close_error', { message: error?.message });
  }
}

function registerDeveloperShortcuts() {
  [
    'F12',
    'CommandOrControl+Shift+I',
    'CommandOrControl+Shift+D'
  ].forEach((accelerator) => {
    try {
      const registered = globalShortcut.register(accelerator, openOrFocusMainDevTools);
      developerShortcutState[accelerator] = registered;
      writeDesktopLog('devtools_shortcut_register', { accelerator, registered });
    } catch (error) {
      developerShortcutState[accelerator] = false;
      writeDesktopLog('devtools_shortcut_register_error', {
        accelerator,
        message: error?.message
      });
    }
  });
}

function getTrustedAdminUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return trustedAdminOrigins.has(parsed.origin) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function resolveAppUrl(rawUrl) {
  if (!rawUrl) {
    return config.adminUrl;
  }

  try {
    const baseUrl = new URL(config.adminUrl);
    const nextUrl = new URL(rawUrl, baseUrl);
    if (!getTrustedAdminUrl(nextUrl)) {
      return config.adminUrl;
    }
    return nextUrl.toString();
  } catch (_) {
    return config.adminUrl;
  }
}

function isWindowOnTrustedAdminOrigin() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return false;
  }

  try {
    const currentUrl = mainWindow.webContents.getURL();
    if (!currentUrl || currentUrl.startsWith('data:text/html')) {
      return false;
    }

    return Boolean(getTrustedAdminUrl(currentUrl));
  } catch (_) {
    return false;
  }
}

function navigateInPage(targetUrl) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  try {
    const url = new URL(targetUrl);
    const pathWithQuery = `${url.pathname}${url.search}${url.hash}`;
    const js = `(function(){
      try { window.history.pushState(null, '', ${JSON.stringify(pathWithQuery)}); window.dispatchEvent(new PopStateEvent('popstate')); } catch(e) {}
    })()`;
    mainWindow.webContents.executeJavaScript(js).catch(() => {});
  } catch (_) {
    // fallback: no navigation needed
  }
}

function openInApp(rawUrl) {
  if (manualOfflineSimulation) {
    manualOfflineSimulation = false;
    refreshTrayMenu();
    broadcastOfflineState();
  }
  if (rawUrl === DESKTOP_ONBOARDING_URL) {
    if (!mainWindow) {
      createMainWindow(DESKTOP_ONBOARDING_URL);
      return;
    }
    loadDesktopOnboardingPage();
    return;
  }

  const targetUrl = resolveAppUrl(rawUrl);
  const savedAdminAccessUrl = normalizeAdminAccessInput(targetUrl);
  if (savedAdminAccessUrl) {
    saveAdminAccessUrl(savedAdminAccessUrl);
  }

  lastLoadedUrl = targetUrl;
  if (!mainWindow) {
    createMainWindow(targetUrl);
    return;
  }

  if (isWindowOnTrustedAdminOrigin()) {
    navigateInPage(targetUrl);
    return;
  }

  mainWindow.loadURL(targetUrl);
}

function parseLaunchUrl(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) {
    return null;
  }

  if (/^https?:\/\//i.test(value)) {
    return value;
  }

  try {
    const protocolUrl = new URL(value);
    if (protocolUrl.protocol !== `${config.protocol}:`) {
      return null;
    }

    const embeddedUrl = protocolUrl.searchParams.get('url');
    if (embeddedUrl) {
      return embeddedUrl;
    }

    const tab = protocolUrl.searchParams.get('tab');
    return tab ? `/admin?tab=${encodeURIComponent(tab)}` : config.adminUrl;
  } catch (_) {
    return null;
  }
}

function isAdminPanelSender(event) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return false;
  }
  if (event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
    return false;
  }
  const senderUrl = event.senderFrame?.url || event.sender?.getURL?.() || '';
  return Boolean(getTrustedAdminUrl(senderUrl));
}

function getOfflineStateSnapshot() {
  return {
    offline: manualOfflineSimulation,
    simulatedOffline: manualOfflineSimulation,
    apiBaseUrl: config.apiBaseUrl,
    meta: offlineApiCache?.getMeta() || null,
    outboxSummary: offlineOutboxStore?.getSummary() || { pendingCount: 0, conflictCount: 0, totalCount: 0, syncing: false }
  };
}

function broadcastOfflineState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('elvador:offline-state-changed', getOfflineStateSnapshot());
  }
}

function setManualOfflineMode(enabled, reason = 'manual') {
  const nextEnabled = Boolean(enabled);
  manualOfflineSimulation = nextEnabled;
  if (nextEnabled) {
    pendingPoller?.stop();
    offlinePrefetcher?.stop();
    offlineOutboxSync?.stop();
  }
  writeDesktopLog('offline panel mode changed', { enabled: nextEnabled, reason });
  refreshTrayMenu();
  broadcastOfflineState();
  if (!nextEnabled && mainWindow && !mainWindow.isDestroyed()) {
    const pendingCount = offlineOutboxStore?.getSummary()?.pendingCount || 0;
    if (lastAdminSession?.token) {
      pendingPoller?.start(lastAdminSession);
      offlinePrefetcher?.start(lastAdminSession);
      offlineOutboxSync?.start(lastAdminSession);
    }
    const finishLiveReload = () => {
      if (!mainWindow || mainWindow.isDestroyed() || manualOfflineSimulation) return;
      if (isWindowOnTrustedAdminOrigin()) {
        mainWindow.webContents.reload();
      } else {
        openInApp(getStartupUrl());
      }
    };
    if (pendingCount > 0 && lastAdminSession?.token && offlineOutboxSync) {
      void offlineOutboxSync.syncPending().finally(finishLiveReload);
    } else {
      finishLiveReload();
    }
  }
  return true;
}

function shouldBlockRequestInManualOffline(rawUrl) {
  if (!rawUrl) {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return true;
  }

  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    return true;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  if (!getTrustedAdminUrl(parsed)) {
    return true;
  }

  if (parsed.pathname.startsWith('/api/') || parsed.pathname.startsWith('/socket.io/')) {
    return true;
  }

  return false;
}

function checkOnlineReachability(targetUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
    } catch (_) {
      resolve({ online: false });
      return;
    }

    const transport = parsedUrl.protocol === 'https:' ? https : parsedUrl.protocol === 'http:' ? http : null;
    if (!transport) {
      resolve({ online: false });
      return;
    }

    let settled = false;
    const finish = (online) => {
      if (settled) return;
      settled = true;
      resolve({ online });
    };

    const request = transport.request(parsedUrl, {
      method: 'GET',
      headers: {
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache'
      }
    }, (response) => {
      const statusCode = Number(response.statusCode || 0);
      response.resume();
      request.destroy();
      finish(statusCode >= 200 && statusCode < 500);
    });

    const timer = setTimeout(() => {
      request.destroy();
      finish(false);
    }, timeoutMs);
    request.on('close', () => clearTimeout(timer));
    request.on('error', () => finish(false));
    request.end();
  });
}

function shouldOpenInsideApp(url) {
  if (String(url || '').startsWith('data:text/html')) {
    return true;
  }

  try {
    const baseUrl = new URL(config.adminUrl);
    const nextUrl = getTrustedAdminUrl(url);
    if (!nextUrl) {
      return false;
    }
    const isPanelPath = nextUrl.pathname === baseUrl.pathname
      || (nextUrl.origin === config.panelOrigin && nextUrl.pathname === '/')
      || /^\/(?:admin(?:\/|$)|[^/]+\/admin(?:\/|$)|admin-access\/[^/]+\/?$)/.test(nextUrl.pathname);
    return isPanelPath;
  } catch (_) {
    return false;
  }
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function loadDesktopOnboardingPage(errorMessage = '') {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  lastLoadedUrl = DESKTOP_ONBOARDING_URL;
  const escapedError = escapeHtml(errorMessage);
  const html = `
<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>Elvador Desktop Kurulum</title>
    <style>
      * { box-sizing: border-box; }
      html, body { margin: 0; min-height: 100%; background: #f6f6f6; color: #111; font-family: Arial, sans-serif; }
      body { min-height: 100vh; display: grid; place-items: center; padding: 24px; }
      main { width: min(560px, 100%); background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 28px; box-shadow: 0 12px 40px rgba(0,0,0,.08); }
      h1 { margin: 0 0 10px; font-size: 24px; line-height: 1.2; }
      p { margin: 0 0 18px; color: #444; line-height: 1.45; }
      label { display: block; margin-bottom: 8px; font-weight: 700; }
      textarea { width: 100%; min-height: 104px; resize: vertical; border: 1px solid #bbb; border-radius: 7px; padding: 12px; font: inherit; line-height: 1.35; }
      textarea:focus { outline: 2px solid #111; outline-offset: 2px; }
      button { margin-top: 14px; width: 100%; border: 0; border-radius: 7px; background: #111; color: #fff; padding: 12px 14px; font-weight: 700; cursor: pointer; }
      button[disabled] { opacity: .55; cursor: wait; }
      .hint { margin-top: 14px; font-size: 13px; color: #666; }
      .error { display: ${escapedError ? 'block' : 'none'}; margin-bottom: 14px; padding: 10px 12px; border-radius: 7px; background: #fff0f0; color: #9b1111; border: 1px solid #f0c8c8; }
    </style>
  </head>
  <body>
    <main>
      <h1>Elvador Desktop kurulumu</h1>
      <p>Bu PC'yi bir otel/admin panel cihazına bağlamak için Superadmin'deki admin erişim QR/linkini buraya yapıştır.</p>
      <div class="error" id="error">${escapedError}</div>
      <form id="setupForm">
        <label for="adminAccessLink">Admin erisim QR/linki</label>
        <textarea id="adminAccessLink" autocomplete="off" spellcheck="false" placeholder="https://chat.elvador.com/admin-access/..."></textarea>
        <button id="saveButton" type="submit">Kaydet ve Elvador'u aç</button>
      </form>
      <p class="hint">Bu bilgi sadece bu bilgisayarda saklanır. Sonraki açılışlarda tekrar sorulmaz; gerekirse tray menüsünden değiştirilebilir.</p>
    </main>
    <script>
      const form = document.getElementById('setupForm');
      const input = document.getElementById('adminAccessLink');
      const button = document.getElementById('saveButton');
      const error = document.getElementById('error');

      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        error.style.display = 'none';
        error.textContent = '';
        button.disabled = true;
        button.textContent = 'Kaydediliyor...';

        try {
          const result = await window.elvadorDesktop.saveAdminAccessLink(input.value);
          if (!result || !result.ok) {
            throw new Error(result?.message || 'Geçerli admin erişim linki bulunamadı.');
          }
        } catch (saveError) {
          error.textContent = saveError.message || 'Link kaydedilemedi.';
          error.style.display = 'block';
          button.disabled = false;
          button.textContent = "Kaydet ve Elvador'u aç";
        }
      });

      input.focus();
    </script>
  </body>
</html>`;

  mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function loadDesktopErrorPage(error = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  const targetUrl = escapeHtml(lastLoadedUrl || config.adminUrl);
  const message = escapeHtml(error.errorDescription || error.message || 'Panel yüklenemedi.');
  const guidance = error.statusCode === 429
    ? 'Sunucu geçici olarak yoğun. Biraz bekleyip yeniden deneyin; oturumunuz korunur.'
    : 'İnternet bağlantısını, VPN/proxy ayarlarını veya admin adresini kontrol edin.';
  const retryDelaySeconds = error.statusCode === 429 ? Math.max(30, error.retryAfterSeconds || 0) : 0;
  const html = `
<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>Elvador Desktop</title>
    <style>
      html, body { margin: 0; height: 100%; background: #111; color: #f5f5f5; font-family: Arial, sans-serif; }
      body { display: grid; place-items: center; }
      .panel { width: min(520px, calc(100vw - 48px)); border: 1px solid #333; border-radius: 10px; padding: 26px; background: #1b1b1b; box-shadow: 0 18px 60px rgba(0,0,0,.35); }
      h1 { margin: 0 0 12px; font-size: 22px; }
      p { margin: 0 0 14px; color: #cfcfcf; line-height: 1.45; }
      code { display: block; padding: 10px; border-radius: 7px; background: #0b0b0b; color: #e6e6e6; white-space: normal; word-break: break-all; }
      button { margin-top: 18px; border: 0; border-radius: 7px; background: #fff; color: #111; padding: 10px 14px; font-weight: 700; cursor: pointer; }
      button:disabled { opacity: .55; cursor: wait; }
    </style>
  </head>
  <body>
    <main class="panel">
      <h1>Elvador paneli yüklenemedi</h1>
      <p>${guidance}</p>
      <p>${message}</p>
      <code>${targetUrl}</code>
      <button id="retryButton" ${retryDelaySeconds ? 'disabled' : ''} onclick="location.href='${targetUrl}'">Yeniden dene</button>
    </main>
    <script>
      let remainingSeconds = ${retryDelaySeconds};
      const retryButton = document.getElementById('retryButton');
      if (remainingSeconds > 0) {
        retryButton.textContent = 'Yeniden dene (' + remainingSeconds + ' sn)';
        const retryTimer = setInterval(() => {
          remainingSeconds -= 1;
          retryButton.disabled = remainingSeconds > 0;
          retryButton.textContent = remainingSeconds > 0 ? 'Yeniden dene (' + remainingSeconds + ' sn)' : 'Yeniden dene';
          if (remainingSeconds <= 0) clearInterval(retryTimer);
        }, 1000);
      }
    </script>
  </body>
</html>`;

  mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function createMainWindow(initialUrl = getStartupUrl()) {
  const iconPath = getAppIconPath();
  const shouldShowOnboarding = initialUrl === DESKTOP_ONBOARDING_URL;
  lastLoadedUrl = shouldShowOnboarding ? DESKTOP_ONBOARDING_URL : resolveAppUrl(initialUrl);

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1100,
    minHeight: 720,
    title: 'Elvador',
    icon: iconPath,
    backgroundColor: '#111111',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      devTools: true,
      autoplayPolicy: 'no-user-gesture-required'
    }
  });

  mainWindow.setMenuBarVisibility(false);

  mainWindow.webContents.on('context-menu', (_event, params) => {
    const hasSelectedText = Boolean(String(params.selectionText || '').trim());
    const canPaste = Boolean(params.isEditable && params.editFlags?.canPaste);
    const editActions = [
      ...(hasSelectedText ? [{ label: 'Kopyala', role: 'copy' }] : []),
      ...(canPaste ? [{ label: 'Yapıştır', role: 'paste' }] : [])
    ];
    // Added copy and paste because the desktop right-click menu previously exposed only shell actions.
    // An admin can now paste a token or link into a panel field without relying on the keyboard shortcut.
    const contextMenu = Menu.buildFromTemplate([
      ...(editActions.length > 0 ? [...editActions, { type: 'separator' }] : []),
      {
        label: `Version ${app.getVersion()}`,
        enabled: false
      },
      { type: 'separator' },
      {
        label: 'QR/Link Sıfırla',
        click: () => {
          manualOfflineSimulation = false;
          activeSessionBrand = '';
          lastAdminSession = null;
          clearAdminAccessUrl();
          pendingPoller?.stop();
          offlinePrefetcher?.stop();
          offlineOutboxSync?.stop();
          offlineApiCache?.clear();
          offlineOutboxStore?.clear();
          refreshTrayMenu();
          loadDesktopOnboardingPage();
        }
      },
      ...(autoUpdater ? [{
        label: 'Güncelleme Kontrol Et',
        click: () => {
          autoUpdater.checkForUpdates().catch(() => {});
        }
      }] : []),
      {
        label: 'Ses Testi',
        click: () => playSoundTest('context-menu-sound-test')
      },
      {
        label: 'Developer Tools',
        accelerator: 'Ctrl+Shift+D',
        click: () => openOrFocusMainDevTools()
      },
      {
        label: 'Developer Tools Kapat',
        enabled: mainWindow.webContents.isDevToolsOpened(),
        click: () => closeMainDevTools()
      },
      {
        label: 'Tani Raporu Ac',
        click: () => openDiagnosticsReport()
      },
      {
        label: 'Log Dosyasini Ac',
        click: () => openDesktopLogFile()
      },
      {
        label: 'Bildirim Izleme Logunu Ac',
        click: () => openNotificationTraceLogFile()
      },
      { type: 'separator' },
      {
        label: `Yakınlaştır (${Math.round((mainWindow.webContents.getZoomFactor()) * 100)}%)`,
        submenu: [
          { label: 'Büyüt', accelerator: 'Ctrl+=', click: () => { mainWindow.webContents.setZoomFactor(mainWindow.webContents.getZoomFactor() + 0.1); } },
          { label: 'Küçült', accelerator: 'Ctrl+-', click: () => { mainWindow.webContents.setZoomFactor(Math.max(0.3, mainWindow.webContents.getZoomFactor() - 0.1)); } },
          { label: 'Sıfırla (100%)', accelerator: 'Ctrl+0', click: () => { mainWindow.webContents.setZoomFactor(1.0); } }
        ]
      },
      { type: 'separator' },
      { label: 'Geri', click: () => mainWindow.webContents.goBack(), enabled: mainWindow.webContents.canGoBack() },
      { label: 'İleri', click: () => mainWindow.webContents.goForward(), enabled: mainWindow.webContents.canGoForward() },
      { label: 'Yenile', click: () => mainWindow.webContents.reload() }
    ]);
    contextMenu.popup();
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    const key = String(input.key || '').toLowerCase();
    const isDevToolsShortcut =
      key === 'f12' ||
      ((input.control || input.meta) && input.shift && (key === 'i' || key === 'd'));

    if (isDevToolsShortcut) {
      event.preventDefault();
      openOrFocusMainDevTools();
      return;
    }

    if (input.control || input.meta) {
      if (key === '=' || key === '+') {
        event.preventDefault();
        mainWindow.webContents.setZoomFactor(mainWindow.webContents.getZoomFactor() + 0.1);
      } else if (key === '-') {
        event.preventDefault();
        mainWindow.webContents.setZoomFactor(Math.max(0.3, mainWindow.webContents.getZoomFactor() - 0.1));
      } else if (key === '0') {
        event.preventDefault();
        mainWindow.webContents.setZoomFactor(1.0);
      }
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (shouldOpenInsideApp(url)) {
      return;
    }

    event.preventDefault();
    shell.openExternal(url);
  });

  mainWindow.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
    if (!manualOfflineSimulation) {
      callback({ cancel: false });
      return;
    }
    callback({ cancel: shouldBlockRequestInManualOffline(details.url) });
  });

  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    const statusCode = Number(details.statusCode);
    const isPanelRequest = mainWindow && !mainWindow.isDestroyed()
      && (details.webContentsId ?? details.webContents?.id) === mainWindow.webContents.id;
    const isMainFrame = isPanelRequest && details.resourceType === 'mainFrame';
    const panelAssetUrl = getTrustedAdminUrl(details.url);
    const isPanelAsset = isPanelRequest && panelNavigationInProgress
      && (details.resourceType === 'script' || details.resourceType === 'stylesheet')
      && Boolean(panelAssetUrl?.pathname.startsWith('/assets/'));
    // 2026-09-30: Cloud Run returned 429 for /admin and its assets; did-finish-load incorrectly marked the black error document as a working panel.
    if (statusCode >= 400 && (isMainFrame || isPanelAsset) && !panelLoadHttpError) {
      const retryAfterValue = headers['retry-after']?.[0] || headers['Retry-After']?.[0];
      const numericDelay = Number(retryAfterValue);
      const retryAfterSeconds = Number.isFinite(numericDelay) && numericDelay >= 0
        ? Math.ceil(numericDelay)
        : Math.max(0, Math.ceil((Date.parse(retryAfterValue) - Date.now()) / 1000)) || 0;
      panelLoadHttpError = {
        statusCode,
        errorCode: statusCode,
        errorDescription: `Sunucu paneli yükleyemedi (HTTP ${statusCode}).`,
        validatedUrl: isMainFrame ? details.url : lastLoadedUrl,
        retryAfterSeconds
      };
      writeDesktopLog('panel_http_load_failed', {
        statusCode,
        resourceType: details.resourceType,
        url: redactUrlToken(details.url),
        retryAfterSeconds
      });
    }
    delete headers['content-security-policy'];
    delete headers['Content-Security-Policy'];
    callback({ responseHeaders: headers });
  });

  mainWindow.webContents.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace && !url.startsWith('data:')) {
      panelNavigationInProgress = true;
      panelLoadHttpError = null;
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }

    const currentUrl = mainWindow.webContents.getURL();
    panelNavigationInProgress = false;
    if (!currentUrl.startsWith('data:text/html')) {
      if (panelLoadHttpError) {
        lastLoadError = panelLoadHttpError;
        lastLoadedUrl = currentUrl;
        refreshTrayMenu();
        loadDesktopErrorPage(lastLoadError);
        return;
      }
      lastLoadError = null;
      lastLoadedUrl = currentUrl;
      refreshTrayMenu();
    }
  });

  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (!String(message || '').includes('[DESKTOP_NOTIFICATION_TRACE]')) {
      return;
    }
    writeNotificationTrace('renderer_console_trace', {
      level,
      message: String(message || ''),
      line,
      sourceId
    });
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) {
      return;
    }

    lastLoadError = {
      errorCode,
      errorDescription,
      validatedUrl
    };
    writeDesktopLog('main_frame_load_failed', {
      errorCode,
      errorDescription,
      url: redactUrlToken(validatedUrl)
    });
    refreshTrayMenu();
    loadDesktopErrorPage(lastLoadError);
  });

  // A frozen renderer cannot open its own right-click menu. Keep diagnosis in
  // the main process, which also owns the tray recovery action.
  mainWindow.on('unresponsive', () => {
    writeDesktopLog('main_window_unresponsive', getCurrentMainWindowState());
  });
  mainWindow.on('responsive', () => {
    writeDesktopLog('main_window_responsive', getCurrentMainWindowState());
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    writeDesktopLog('main_renderer_gone', {
      reason: details.reason,
      exitCode: details.exitCode,
      window: getCurrentMainWindowState()
    });
  });

  mainWindow.on('close', (event) => {
    if (isQuitting) {
      return;
    }

    event.preventDefault();
    writeNotificationTrace('main_window_close_to_tray', getCurrentMainWindowState());
    mainWindow.hide();
  });

  mainWindow.on('focus', () => {
    writeNotificationTrace('main_window_focus', getCurrentMainWindowState());
    dismissNativeOverlaysForActivePanel('window_focus');
  });
  mainWindow.on('blur', () => writeNotificationTrace('main_window_blur', getCurrentMainWindowState()));
  mainWindow.on('show', () => writeNotificationTrace('main_window_show', getCurrentMainWindowState()));
  mainWindow.on('hide', () => writeNotificationTrace('main_window_hide', getCurrentMainWindowState()));
  mainWindow.on('minimize', () => writeNotificationTrace('main_window_minimize', getCurrentMainWindowState()));
  mainWindow.on('restore', () => writeNotificationTrace('main_window_restore', getCurrentMainWindowState()));

  mainWindow.on('closed', () => {
    writeNotificationTrace('main_window_closed');
    mainWindow = null;
  });

  // 2026-11-23: Preserve Chromium HTTP cache across restarts so offline launches can load the panel bundle; webDeployMonitor handles live deploy refreshes.
  if (shouldShowOnboarding) {
    loadDesktopOnboardingPage();
  } else {
    mainWindow.loadURL(lastLoadedUrl);
  }
}

function configureAutoStart() {
  if (!app.isPackaged || process.platform !== 'win32') {
    return;
  }

  app.setLoginItemSettings({
    openAtLogin: config.autoStartEnabled,
    openAsHidden: true
  });
}

function createTray() {
  const iconPath = getAppIconPath();
  tray = new Tray(createTrayIcon(iconPath));
  tray.setToolTip('Elvador');
  refreshTrayMenu();
  tray.on('click', () => focusMainWindow());
}

function restartDesktopFromTray() {
  // A white or frozen panel cannot use its own menu. Relaunch the entire shell
  // from the tray while preserving the Chromium profile and login session.
  writeDesktopLog('tray_recovery_restart_requested', {
    window: getCurrentMainWindowState(),
    lastLoadError: lastLoadError ? {
      errorCode: lastLoadError.errorCode,
      errorDescription: lastLoadError.errorDescription,
      url: redactUrlToken(lastLoadError.validatedUrl)
    } : null
  });
  markStartupState('quit', { quitAt: new Date().toISOString(), reason: 'tray_recovery_restart' });
  app.relaunch();
  app.exit(0);
}

function refreshNativeAppIcons() {
  const iconPath = getAppIconPath();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setIcon(iconPath);
  }
  if (tray && !tray.isDestroyed()) {
    tray.setImage(createTrayIcon(iconPath));
  }
}

function refreshTrayMenu() {
  if (!tray) {
    return;
  }

  const loadStatusLabel = lastLoadError
    ? 'Status: Panel yüklenemedi'
    : 'Status: Panel hazir';
  const versionStatusLabel = `Version: ${app.getVersion()}`;
  const pollerState = pendingPoller?.getState();
  const savedAdminAccessUrl = getSavedAdminAccessUrl();
  const accessStatusLabel = savedAdminAccessUrl
    ? 'Admin access: kayitli'
    : 'Admin access: kurulum gerekli';
  const notificationStatusLabel = `Pending: ${pollerState?.totalPending || 0} | Active notifications: ${lastNotificationState.activeCount}`;
  const pollerStatusLabel = pollerState?.active
    ? `Notifier: aktif${pollerState.lastError ? ` (${pollerState.lastError})` : ''}`
    : 'Notifier: oturum bekliyor';
  const prefetchState = offlinePrefetcher?.getState();
  const offlineMeta = prefetchState?.meta || offlineApiCache?.getMeta();
  const outboxSummary = offlineOutboxStore?.getSummary() || { pendingCount: 0, conflictCount: 0, totalCount: 0 };
  let offlineStatusLabel = 'Çevrimdışı Yedek: bekleniyor';
  if (manualOfflineSimulation) {
    offlineStatusLabel = 'Çevrimdışı Mod: AKTİF (bağlantı kesik)';
  } else if (offlineMeta?.savedAt) {
    const parsedTime = Date.parse(offlineMeta.savedAt);
    const timeLabel = Number.isFinite(parsedTime)
      ? new Date(parsedTime).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })
      : '-';
    offlineStatusLabel = `Çevrimdışı Yedek: hazir (${timeLabel} · ${offlineMeta.entryCount || 0} kayıt)`;
  }
  const outboxStatusLabel = outboxSummary.totalCount > 0
    ? `Çevrimdışı Kuyruk: ${outboxSummary.pendingCount} bekliyor, ${outboxSummary.conflictCount} çakışma`
    : 'Çevrimdışı Kuyruk: boş';

  tray.setContextMenu(Menu.buildFromTemplate([
    {
      label: versionStatusLabel,
      enabled: false
    },
    {
      label: loadStatusLabel,
      enabled: false
    },
    {
      label: notificationStatusLabel,
      enabled: false
    },
    {
      label: pollerStatusLabel,
      enabled: false
    },
    {
      label: offlineStatusLabel,
      enabled: false
    },
    {
      label: outboxStatusLabel,
      enabled: false
    },
    { type: 'separator' },
    {
      label: 'Elvador Aç',
      click: () => openInApp(getStartupUrl())
    },
    manualOfflineSimulation
      ? {
          label: 'Çevrimdışı Moddan Çık (Canlıya Dön)',
          click: () => {
            focusMainWindow();
            setManualOfflineMode(false, 'tray');
          }
        }
      : {
          label: 'Çevrimdışı Modu Aç (İnterneti Kes)',
          click: () => {
            focusMainWindow();
            setManualOfflineMode(true, 'tray');
          }
        },
    {
      label: 'Yedeği Şimdi Güncelle',
      enabled: Boolean(prefetchState?.active) && !manualOfflineSimulation,
      click: () => {
        void offlinePrefetcher?.syncNow({ manual: true });
      }
    },
    {
      label: "Elvador'u Yeniden Başlat",
      click: () => restartDesktopFromTray()
    },
    {
      label: 'QR/Link Sıfırla',
      click: () => {
        manualOfflineSimulation = false;
        activeSessionBrand = '';
        lastAdminSession = null;
        clearAdminAccessUrl();
        pendingPoller?.stop();
        offlinePrefetcher?.stop();
        offlineOutboxSync?.stop();
        offlineApiCache?.clear();
        offlineOutboxStore?.clear();
        refreshTrayMenu();
        focusMainWindow();
        loadDesktopOnboardingPage();
      }
    },
    {
      label: 'Test Bildirimi',
      click: () => {
        notificationService?.showNotification({
          id: `desktop-test-${Date.now()}`,
          title: 'Elvador Desktop',
          body: 'Test bildirimi çalışıyor.',
          url: '/admin',
          persist: true,
          category: 'desktop-test'
        });
      }
    },
    {
      label: 'Ses Testi',
      click: () => playSoundTest('tray-sound-test')
    },
    {
      label: 'Developer Tools',
      click: () => openOrFocusMainDevTools()
    },
    {
      label: 'Developer Tools Kapat',
      enabled: mainWindow?.webContents?.isDevToolsOpened() || false,
      click: () => closeMainDevTools()
    },
    {
      label: 'Tani Raporu Ac',
      click: () => openDiagnosticsReport()
    },
    {
      label: 'Log Dosyasini Ac',
      click: () => openDesktopLogFile()
    },
    {
      label: 'Bildirim Izleme Logunu Ac',
      click: () => openNotificationTraceLogFile()
    },
    { type: 'separator' },
    {
      label: 'Çıkış',
      click: () => {
        isQuitting = true;
        pendingPoller?.stop();
        offlinePrefetcher?.stop();
        offlineOutboxSync?.stop();
        offlineApiCache?.flushSync();
        offlineOutboxStore?.flushSync();
        notificationService?.clearAll();
        notificationSoundService?.stopNotificationSound('quit');
        app.quit();
      }
    }
  ]));
}

function isInternalOnboardingSender(event) {
  const senderUrl = event.senderFrame?.url || event.sender?.getURL?.() || '';
  return String(senderUrl).startsWith('data:text/html');
}

async function loadCustomizationModule() {
  // 2026-10-15: Electron 22 ia32 cannot import ESM from ASAR, so installed
  // size preferences and previews must load the explicitly unpacked contract.
  const modulePath = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'src', 'uiCustomization.mjs')
    : path.join(__dirname, 'uiCustomization.mjs');
  try {
    return await import(pathToFileURL(modulePath).href);
  } catch (error) {
    writeDesktopLog('notification customization module failed', {
      code: error.code || null,
      message: error.message,
      arch: process.arch,
      electronVersion: process.versions.electron
    });
    throw error;
  }
}

function readJwtPayload(token) {
  try {
    const encodedPayload = String(token || '').split('.')[1];
    if (!encodedPayload) return null;
    const normalized = encodedPayload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch (_) {
    return null;
  }
}

function getDesktopSessionOwner(session = {}) {
  const tokenPayload = readJwtPayload(session.token);
  const accountId = session.adminUserId
    || session.user?.adminUserId
    || tokenPayload?.adminUserId
    || session.username
    || session.user?.username
    || '';
  const brand = session.brand || session.user?.brand || tokenPayload?.brand || '';
  return `${brand}:${accountId}`;
}

function registerIpcHandlers() {
  let customizationOwner = '';
  let previewGeneration = 0;
  ipcMain.handle('elvador:recordings:get-headphones', async event => {
    if (process.platform !== 'win32' || !isAdminPanelSender(event)) {
      throw new Error('Recording output unavailable in this window');
    }
    try {
      return await getRecordingHeadphones();
    } catch (error) {
      writeDesktopLog('recording_headphones_probe_failed', { code: error.cause?.code, killed: error.cause?.killed });
      throw error;
    }
  });
  ipcMain.handle('elvador:preview-ui-customization', async (event, payload = {}) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow.webContents.mainFrame || JSON.stringify(payload).length > 12000) return { shown: false };
    const owner = customizationOwner;
    const generation = ++previewGeneration;
    const { desktopNotificationPresentation } = await loadCustomizationModule();
    if (owner !== customizationOwner || generation !== previewGeneration) return { shown: false };
    const previewRequestId = typeof payload.previewRequestId === 'string' && /^[\w-]{1,80}$/.test(payload.previewRequestId) ? payload.previewRequestId : undefined;
    return notificationService?.showCustomizationPreview(desktopNotificationPresentation(payload.preferences), payload.category, previewRequestId) || { shown: false };
  });
  ipcMain.handle('elvador:close-ui-customization-preview', event => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) return { ok: false };
    previewGeneration++;
    notificationService?.closeCustomizationPreview(); return { ok: true };
  });
  ipcMain.handle('elvador:set-ui-customization', async (event, preferences) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) return { ok: false };
    if (JSON.stringify(preferences || {}).length > 12000) return { ok: false };
    const deliveryOwner = String(preferences?.desktopNotificationPreferencesOwner || '');
    if (deliveryOwner && deliveryOwner !== customizationOwner) {
      writeDesktopLog('notification delivery preferences rejected', {
        reason: 'owner_changed'
      });
      return { ok: false, reason: 'owner_changed' };
    }
    if (
      Object.prototype.hasOwnProperty.call(
        preferences || {},
        'desktopNotificationPreferencesLoaded'
      )
    ) {
      pendingPoller?.setNotificationPreferences(
        preferences.desktopNotificationPreferences,
        preferences.desktopNotificationPreferencesLoaded === true
      );
    }
    const owner = customizationOwner;
    const { desktopNotificationPresentation, CUSTOMIZATION_VERSION } = await loadCustomizationModule();
    if (owner !== customizationOwner) return { ok: false };
    notificationService?.setCustomization(desktopNotificationPresentation(preferences));
    writeDesktopLog('notification customization applied', { version: CUSTOMIZATION_VERSION });
    return { ok: true };
  });
  ipcMain.on('elvador:notification-trace', (event, traceEvent, details = {}) => {
    if (event.sender !== mainWindow?.webContents) {
      return;
    }
    writeNotificationTrace(String(traceEvent || 'renderer_trace'), {
      origin: 'renderer_preload',
      ...(details && typeof details === 'object' ? details : {})
    });
  });

  ipcMain.handle('elvador:get-desktop-info', () => ({
    isDesktopShell: true,
    platform: process.platform,
    adminUrl: config.adminUrl,
    apiBaseUrl: config.apiBaseUrl,
    version: app.getVersion(),
    notificationState: notificationService?.getState() || lastNotificationState,
    pendingPollerState: pendingPoller?.getState() || null,
    lastLoadError
  }));

  ipcMain.handle('elvador:sync-admin-session', (_event, session = {}) => {
    const owner = getDesktopSessionOwner(session);
    if (owner !== customizationOwner) { notificationService?.setCustomization(null); customizationOwner = owner; }
    activeSessionBrand = String(session.brand || session.user?.brand || activeSessionBrand || '').trim().toLowerCase();
    lastAdminSession = session && session.token ? { ...session } : null;
    if (!manualOfflineSimulation) {
      pendingPoller?.start(session);
      offlinePrefetcher?.start(session);
      offlineOutboxSync?.start(session);
      if ((offlineOutboxStore?.getSummary()?.pendingCount || 0) > 0) {
        void offlineOutboxSync?.syncPending();
      }
    }
    refreshTrayMenu();
    return {
      ok: true,
      pendingPollerState: pendingPoller?.getState() || null,
      offlinePrefetchState: offlinePrefetcher?.getState() || null,
      outboxSummary: offlineOutboxStore?.getSummary() || null
    };
  });

  ipcMain.handle('elvador:clear-admin-session', () => {
    notificationService?.setCustomization(null);
    customizationOwner = '';
    activeSessionBrand = '';
    lastAdminSession = null;
    pendingPoller?.stop();
    offlinePrefetcher?.stop();
    offlineOutboxSync?.stop();
    refreshTrayMenu();
    return { ok: true };
  });

  ipcMain.handle('elvador:offline:get-state', (event) => {
    if (!isAdminPanelSender(event)) {
      return { offline: false, simulatedOffline: false, meta: null, outboxSummary: null };
    }
    return getOfflineStateSnapshot();
  });

  ipcMain.handle('elvador:offline:cache-put', (event, payload = {}) => {
    if (!isAdminPanelSender(event) || !offlineApiCache || manualOfflineSimulation) {
      return { ok: false };
    }
    if (!payload || typeof payload.url !== 'string' || typeof payload.body !== 'string') {
      return { ok: false, reason: 'invalid_payload' };
    }
    // 2026-12-29: Preserve ETag from live panel responses; if the header was unavailable
    // (e.g. older backend/CORS), retain the stored ETag only when the cached body is identical.
    let etag = typeof payload.etag === 'string' && payload.etag.trim() ? payload.etag.trim() : null;
    if (!etag) {
      const existing = offlineApiCache.get(payload.url);
      if (existing?.hit && existing.etag && existing.body === payload.body) {
        etag = existing.etag;
      }
    }
    return offlineApiCache.set(payload.url, {
      status: payload.status,
      contentType: payload.contentType,
      body: payload.body,
      brand: activeSessionBrand || undefined,
      etag
    });
  });

  ipcMain.handle('elvador:offline:cache-get', (event, url = '') => {
    if (!isAdminPanelSender(event) || !offlineApiCache || typeof url !== 'string') {
      return { hit: false };
    }
    return offlineApiCache.get(url);
  });

  ipcMain.handle('elvador:offline:check-online', async (event) => {
    if (!isAdminPanelSender(event)) {
      return { online: false };
    }
    if (manualOfflineSimulation) {
      return { online: false, simulatedOffline: true };
    }
    const result = await checkOnlineReachability(config.adminUrl, 4000);
    writeDesktopLog('offline reachability check', {
      online: result.online,
      targetOrigin: new URL(config.adminUrl).origin,
      senderOrigin: getTrustedAdminUrl(event.senderFrame?.url || event.sender?.getURL?.() || '')?.origin || null
    });
    return result;
  });

  ipcMain.handle('elvador:offline:exit-manual', (event) => {
    if (!isAdminPanelSender(event)) {
      return { ok: false };
    }
    return { ok: setManualOfflineMode(false, 'banner_button') };
  });

  ipcMain.handle('elvador:offline:queue-write', (event, payload = {}) => {
    if (!isAdminPanelSender(event) || !offlineApiCache || !offlineOutboxStore) {
      return {
        allowed: false,
        status: 503,
        body: { success: false, offline: true, error: 'Bu işlem çevrimdışı modda yapılamaz.' }
      };
    }
    const result = applyOfflineWrite({
      method: payload.method,
      url: payload.url,
      body: payload.body,
      brand: activeSessionBrand || undefined,
      cache: offlineApiCache,
      outbox: offlineOutboxStore
    });
    refreshTrayMenu();
    broadcastOfflineState();
    return result;
  });

  ipcMain.handle('elvador:offline:outbox-list', (event) => {
    if (!isAdminPanelSender(event) || !offlineOutboxStore) {
      return { items: [], summary: { pendingCount: 0, conflictCount: 0, totalCount: 0, syncing: false } };
    }
    return {
      items: offlineOutboxStore.list(),
      summary: offlineOutboxStore.getSummary()
    };
  });

  ipcMain.handle('elvador:offline:outbox-retry', async (event, itemId = null) => {
    if (!isAdminPanelSender(event) || !offlineOutboxSync || manualOfflineSimulation) {
      return { ok: false, reason: manualOfflineSimulation ? 'simulated_offline' : 'unavailable' };
    }
    if (lastAdminSession?.token) {
      offlineOutboxSync.start(lastAdminSession);
    }
    const res = await offlineOutboxSync.syncPending({
      includeConflicts: true,
      onlyItemId: typeof itemId === 'string' && itemId ? itemId : null
    });
    refreshTrayMenu();
    broadcastOfflineState();
    return res;
  });

  ipcMain.handle('elvador:offline:outbox-discard', (event, itemId = '') => {
    if (!isAdminPanelSender(event) || !offlineOutboxStore || typeof itemId !== 'string' || !itemId) {
      return { ok: false };
    }
    const currentItems = offlineOutboxStore.list();
    const targetItem = currentItems.find((entry) => entry.id === itemId) || null;
    const removed = offlineOutboxStore.removeItem(itemId);
    if (removed && targetItem?.tempId) {
      for (const candidate of currentItems) {
        if (candidate.id === itemId) continue;
        const bodyText = candidate.body ? JSON.stringify(candidate.body) : '';
        if (
          (typeof candidate.url === 'string' && candidate.url.includes(targetItem.tempId))
          || bodyText.includes(targetItem.tempId)
        ) {
          offlineOutboxStore.removeItem(candidate.id);
        }
      }
    }
    if (removed && offlineApiCache) {
      replayOutboxOnCache({ outbox: offlineOutboxStore, cache: offlineApiCache });
    }
    refreshTrayMenu();
    broadcastOfflineState();
    return { ok: removed, reverted: Boolean(removed), summary: offlineOutboxStore.getSummary() };
  });

  ipcMain.handle('elvador:notification-read-state-applied', (_event, details = {}) => {
    writeDesktopLog('web notification read state applied', {
      category: details?.category || null,
      requestId: details?.requestId || null,
      seenKey: details?.seenKey || null,
      phase: details?.phase || 'state_written',
      cardClassName: details?.cardClassName || null
    });
    return { ok: true };
  });

  ipcMain.handle('elvador:save-admin-access-link', (event, rawValue = '') => {
    if (!isInternalOnboardingSender(event)) {
      return {
        ok: false,
        message: 'Admin access link can only be changed from the desktop setup screen.'
      };
    }

    const adminAccessUrl = saveAdminAccessUrl(rawValue);
    if (!adminAccessUrl) {
      return {
        ok: false,
        message: 'Geçerli admin erişim linki bulunamadı.'
      };
    }

    openInApp(adminAccessUrl);
    return {
      ok: true,
      adminAccessUrl
    };
  });

  ipcMain.handle('elvador:show-native-notification', (_event, payload = {}) => {
    const directBridgeRegistration = payload?.bridgeSource === 'page-direct'
      ? pendingPoller?.registerDirectNotification(payload)
      : null;
    writeNotificationTrace('native_notification_requested', {
      origin: payload?.bridgeSource || 'renderer_unknown',
      id: payload?.id || null,
      category: payload?.category || null,
      requestId: payload?.requestId || null,
      count: payload?.count || null,
      acknowledgementKey: payload?.acknowledgementKey || null,
      playSound: payload?.playSound === true,
      directBridgeRegistration
    });
    return notificationService.showNotification(payload);
  });

  ipcMain.handle('elvador:acknowledge-native-notification', (_event, payload = {}) => {
    const nativeResult = notificationService?.acknowledgeNotification(payload) || {
      acknowledged: false,
      reason: 'notification_service_unavailable'
    };
    const pollerResult = pendingPoller?.acknowledgePendingNotification(payload) || {
      suppressedCount: 0
    };
    return {
      ...nativeResult,
      suppressedCount: pollerResult.suppressedCount
    };
  });

  ipcMain.handle('elvador:play-notification-sound', (_event, options = {}) => {
    return notificationSoundService?.playNotificationSound(options) || {
      played: false,
      reason: 'sound_service_unavailable'
    };
  });

  ipcMain.handle('elvador:stop-notification-sound', (_event, reason = 'renderer_request') => {
    notificationSoundService?.stopNotificationSound(reason);
    return { stopped: true };
  });
}

if (!gotSingleInstanceLock) {
  writeDesktopLog('single instance lock unavailable, quitting');
  app.quit();
} else {
  app.on('child-process-gone', (_event, details) => {
    writeDesktopLog('electron_child_process_gone', {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode
    });
  });

  app.on('second-instance', (_event, argv) => {
    const urlArg = argv.map(parseLaunchUrl).find(Boolean);
    focusMainWindow();
    if (urlArg) {
      openInApp(urlArg);
    }
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    const launchUrl = parseLaunchUrl(url);
    focusMainWindow();
    if (launchUrl) {
      openInApp(launchUrl);
    }
  });

  app.whenReady().then(() => {
    if (isStoreUpdaterSmokeTest) {
      const smokeResult = {
        windowsStore: process.windowsStore === true,
        storeBuildDetected: IS_MICROSOFT_STORE_BUILD,
        electronUpdaterLoaded: autoUpdater !== null
      };
      writeDesktopLog('store updater smoke test', smokeResult);
      if (process.env.ELVADOR_STORE_SMOKE_REPORT) {
        try {
          fs.writeFileSync(process.env.ELVADOR_STORE_SMOKE_REPORT, `${JSON.stringify(smokeResult)}\n`, 'utf8');
        } catch (error) {
          writeDesktopLog('store updater smoke report failed', { message: error?.message });
          app.exit(1);
          return;
        }
      }
      const requireWindowsStore = process.env.ELVADOR_STORE_SMOKE_REQUIRE_WINDOWS_STORE === 'true';
      const passed = smokeResult.storeBuildDetected
        && !smokeResult.electronUpdaterLoaded
        && (!requireWindowsStore || smokeResult.windowsStore);
      app.exit(passed ? 0 : 1);
      return;
    }

    desktopSettings = readDesktopSettings();
    writeDesktopLog('app ready', {
      packaged: app.isPackaged,
      windowsStore: process.windowsStore === true,
      storeBuildDetected: IS_MICROSOFT_STORE_BUILD,
      electronUpdaterLoaded: autoUpdater !== null,
      resourcesPath: process.resourcesPath,
      adminUrl: config.adminUrl,
      apiBaseUrl: config.apiBaseUrl
    });

    app.setName('Elvador');
    if (process.platform === 'win32') {
      app.setAppUserModelId(config.appUserModelId);
    }
    configureAutoStart();
    app.setAsDefaultProtocolClient(config.protocol);
    registerDeveloperShortcuts();
    notificationSoundService = createNativeNotificationSoundService({
      writeLog: writeDesktopLog
    });

    const iconPath = getAppIconPath();
    notificationService = createNativeNotificationService({
      appIconPath: iconPath,
      reservationIconUrl: getNotificationIconDataUrl('reservation.svg'),
      housekeepingIconUrl: getNotificationIconDataUrl('Housekeeping.svg'),
      clockIconUrl: getNotificationIconDataUrl('clock.svg'),
      notificationsIconUrl: getNotificationIconDataUrl('Notifications.svg'),
      overlayPreloadPath: path.join(__dirname, 'overlayPreload.js'),
      focusApp: focusMainWindow,
      openInApp,
      playSound: (options) => notificationSoundService.playNotificationSound(options),
      stopSound: (reason) => notificationSoundService.stopNotificationSound(reason),
      writeLog: writeDesktopLog,
      shouldShowOverlay: (notification) => (
        notification?.showWhenPanelActive === true || !isMainWindowActiveForNotifications()
      ),
      onNotificationOpened: (payload) => {
        pendingPoller?.acknowledgePendingNotification(payload);
        // 2026-08-15: Only an overlay click reaches this callback. Mark it as
        // user-initiated so the panel clears the matching visual alert.
        mainWindow?.webContents?.send('elvador:notification-opened', {
          ...payload,
          userInitiated: true
        });
      },
      onNotificationMinimized: (payload) => {
        pendingPoller?.acknowledgePendingNotification(payload);
        mainWindow?.webContents?.send('elvador:notification-minimized', payload);
      },
      onChange: (state) => {
        lastNotificationState = state;
        refreshTrayMenu();
      }
    });
    pendingPoller = createDesktopPendingPoller({
      apiBaseUrl: config.apiBaseUrl,
      reminderIntervalMs: config.notificationReminderMs,
      showNotification: (payload) => notificationService.showNotification(payload),
      dismissNotification: (payload) => notificationService.dismissNotification(payload),
      writeLog: writeDesktopLog,
      onStateChange: () => refreshTrayMenu()
    });
    offlineApiCache = createOfflineApiCache({
      userDataDir: app.getPath('userData'),
      safeStorage,
      writeLog: writeDesktopLog
    });
    offlineApiCache.loadFromDisk();
    offlineOutboxStore = createOfflineOutboxStore({
      userDataDir: app.getPath('userData'),
      safeStorage,
      writeLog: writeDesktopLog
    });
    offlineOutboxStore.loadFromDisk();
    offlinePrefetcher = createOfflinePrefetcher({
      apiBaseUrl: config.apiBaseUrl,
      cache: offlineApiCache,
      writeLog: writeDesktopLog,
      onStateChange: () => {
        refreshTrayMenu();
        broadcastOfflineState();
      }
    });
    offlineOutboxSync = createOfflineOutboxSync({
      apiBaseUrl: config.apiBaseUrl,
      outbox: offlineOutboxStore,
      writeLog: writeDesktopLog,
      onStateChange: () => {
        refreshTrayMenu();
        broadcastOfflineState();
      },
      onSyncComplete: async () => {
        if (!manualOfflineSimulation && offlinePrefetcher) {
          await offlinePrefetcher.syncNow({ manual: true });
        }
        refreshTrayMenu();
        broadcastOfflineState();
      }
    });
    webDeployMonitor = createWebDeployMonitor({
      adminUrl: config.adminUrl,
      intervalMs: config.webDeployCheckIntervalMs,
      timeoutMs: config.webDeployRequestTimeoutMs,
      onDeploymentChanged: reloadPanelForWebDeploy,
      onStateChange: ({ event, details }) => emitWebDeployBrowserLog(event, details),
      writeLog: writeDesktopLog
    });

    registerIpcHandlers();
    createMainWindow();
    createTray();
    // Reapply the shared ICO after both native Windows surfaces exist so a stale shell image is not retained.
    refreshNativeAppIcons();
    webDeployMonitor.start();
    startDevelopmentSourceWatcher();
    if (app.isPackaged && autoUpdater) {
      autoUpdater.logger = { info: (m) => writeDesktopLog('updater:info', m), warn: (m) => writeDesktopLog('updater:warn', m), error: (m) => writeDesktopLog('updater:error', m) };
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('update-available', (info) => {
      writeDesktopLog('update available', { version: info?.version });
      });
      autoUpdater.on('update-downloaded', (info) => {
      writeDesktopLog('update downloaded', { version: info?.version });
      const updateVersion = String(info?.version || '').trim() || 'unknown';
      if (updatePromptState.open) {
        writeDesktopLog('update_prompt_skip', { version: updateVersion, reason: 'already_open' });
        return;
      }
      if (updatePromptState.dismissedVersion === updateVersion || updatePromptState.promptedVersion === updateVersion) {
        writeDesktopLog('update_prompt_skip', { version: updateVersion, reason: 'already_prompted' });
        return;
      }
      updatePromptState = {
        open: true,
        promptedVersion: updateVersion,
        dismissedVersion: updatePromptState.dismissedVersion
      };
      writeDesktopLog('update_prompt_show', { version: updateVersion });
      const { dialog } = require('electron');
      dialog.showMessageBox(mainWindow || null, {
        type: 'info',
        title: 'Güncelleme Hazır',
        message: `Elvador v${info?.version} indirildi.`,
        detail: 'Güncellemeyi yüklemek için uygulama yeniden başlatılacak.',
        buttons: ['Şimdi Yeniden Başlat', 'Sonra'],
        defaultId: 0,
        noLink: true
      }).then((result) => {
        const accepted = result.response === 0;
        updatePromptState = {
          open: false,
          promptedVersion: updateVersion,
          dismissedVersion: accepted ? updatePromptState.dismissedVersion : updateVersion
        };
        writeDesktopLog('update_prompt_choice', {
          version: updateVersion,
          choice: accepted ? 'install' : 'later'
        });
        if (accepted) {
          isQuitting = true;
          setImmediate(() => autoUpdater.quitAndInstall(false, true));
        }
      });
    });
    autoUpdater.on('error', (err) => {
      writeDesktopLog('updater error', { message: err?.message });
      });
      setTimeout(() => { autoUpdater.checkForUpdates().catch(() => {}); }, 10000);
      setInterval(() => { autoUpdater.checkForUpdates().catch(() => {}); }, AUTO_UPDATE_CHECK_INTERVAL_MS);
    } else if (IS_MICROSOFT_STORE_BUILD) {
      writeDesktopLog('Microsoft Store distribution: electron-updater disabled');
    } else {
      writeDesktopLog('development mode: release updater disabled');
    }

    writeDesktopLog('main window and tray created');
    startupStableTimer = setTimeout(() => {
      markStartupState('stable', {
        stableAt: new Date().toISOString()
      });
      writeDesktopLog('startup marked stable', {
        gpuSafeModeEnabled: GPU_SAFE_MODE_ENABLED,
        gpuSafeModePersisted: GPU_SAFE_MODE_PERSISTED,
        gpuSafeModeAutoFallback: GPU_SAFE_MODE_AUTO_FALLBACK
      });
    }, 30000);
  }).catch((error) => {
    writeDesktopLog('app ready failed', {
      message: error?.message,
      stack: error?.stack
    });
  });

  app.on('activate', () => {
    focusMainWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    developmentSourceWatcher?.close();
    developmentSourceWatcher = null;
    clearTimeout(developmentReloadTimer);
    developmentReloadTimer = null;
    if (startupStableTimer) {
      clearTimeout(startupStableTimer);
      startupStableTimer = null;
    }
    markStartupState('quit', {
      quitAt: new Date().toISOString()
    });
    pendingPoller?.stop();
    offlinePrefetcher?.stop();
    offlineOutboxSync?.stop();
    offlineApiCache?.flushSync();
    offlineOutboxStore?.flushSync();
    webDeployMonitor?.stop();
    notificationSoundService?.stopNotificationSound('before_quit');
    globalShortcut.unregisterAll();
  });

  app.on('window-all-closed', () => {
    // Keep the app alive in tray unless the user explicitly quits.
  });
}
