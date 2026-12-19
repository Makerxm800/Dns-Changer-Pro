import { app, BrowserWindow, ipcMain, Menu, Tray, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyDnsConfiguration,
  flushOsDnsCache,
  getSystemPlatformInfo,
  listNetworkAdapters,
  resolveAdapterScope,
  resolveDomain,
  resetDnsToDhcp,
  testDnsServerLatency,
} from './dnsEngine.js';
import { createStore, normalizeServerPayload } from './settingsStore.js';
import { applyGitUpdate, checkForGitUpdates } from './gitUpdater.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, '..');
const isSmoke = process.env.DNS_CHANGER_PRO_SMOKE === '1';
const screenshotDir = process.env.DNS_CHANGER_PRO_SCREENSHOT_DIR || null;

// Allow tests / smoke runs to isolate userData.
if (process.env.DNS_CHANGER_PRO_USER_DATA) {
  app.setPath('userData', process.env.DNS_CHANGER_PRO_USER_DATA);
}

let mainWindow = null;
let tray = null;
let isQuitting = false;
let store = null;
let failoverTimer = null;
let failoverFailures = 0;
let failoverRunning = false;
let quitRestoreInProgress = false;
let quitRestoreDone = false;

function getStore() {
  if (!store) {
    store = createStore(app.getPath('userData'));
  }
  return store;
}

function resolveAssetPath(...segments) {
  const unpackedPath = path.join(process.resourcesPath || '', 'app.asar.unpacked', ...segments);
  if (fs.existsSync(unpackedPath)) return unpackedPath;
  const localPath = path.join(appRoot, ...segments);
  if (fs.existsSync(localPath)) return localPath;
  return localPath;
}

function syncStartupSetting(settings) {
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(settings.launchOnStartup),
      openAsHidden: Boolean(settings.startMinimized),
    });
  } catch {
    // Ignore on unsupported platforms
  }
}

function sendStateChanged() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dns:state-changed', getStore().load());
  }
}

/** Adapter names targeted by the current settings scope. */
async function scopedAdapterNames(state) {
  const st = state || getStore().load();
  const { adapters } = await listNetworkAdapters();
  const names = resolveAdapterScope(st.settings, adapters);
  if (names.length === 0) {
    throw new Error(
      st.settings.adapterScope === 'selected'
        ? 'None of the selected adapters are available. Pick adapters again in Settings.'
        : 'No network adapters found.'
    );
  }
  return names;
}

async function applyServer(server, state) {
  const st = state || getStore().load();
  const adapters = await scopedAdapterNames(st);
  const res = await applyDnsConfiguration({
    ...server,
    adapters,
    ipv6Mode: st.settings.ipv6Mode,
    autoFlush: st.settings.autoFlushCache,
    elevatePromptMode: st.settings.elevatePromptMode,
  });
  const next = getStore().load();
  const payload = normalizeServerPayload(server);
  next.activeServerId = payload?.id || server.id || 'custom';
  next.lastUsedServerId = next.activeServerId;
  next.activeServer = payload;
  next.lastServer = payload;
  getStore().save(next);
  rebuildTrayMenu();
  return res;
}

async function resetToDhcp(state) {
  const st = state || getStore().load();
  const adapters = await scopedAdapterNames(st);
  const res = await resetDnsToDhcp({
    adapters,
    autoFlush: st.settings.autoFlushCache,
    elevatePromptMode: st.settings.elevatePromptMode,
  });
  const next = getStore().load();
  next.activeServerId = null;
  next.activeServer = null;
  getStore().save(next);
  rebuildTrayMenu();
  return res;
}

function rebuildTrayMenu() {
  if (!tray) return;
  const st = getStore().load();
  const activeLabel = st.activeServer
    ? `Active DNS: ${st.activeServer.name} (${st.activeServer.primary})`
    : st.activeServerId
      ? `Active DNS: ${st.activeServerId}`
      : 'DNS: Default / DHCP';
  const menu = Menu.buildFromTemplate([
    { label: 'DNS Changer Pro', enabled: false },
    { label: activeLabel, enabled: false },
    { type: 'separator' },
    {
      label: 'Open Dashboard',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    {
      label: 'Flush DNS Cache',
      click: async () => {
        try {
          const current = getStore().load();
          const res = await flushOsDnsCache({
            elevatePromptMode: current.settings.elevatePromptMode,
          });
          getStore().appendLog({
            level: 'info',
            action: 'FLUSH_CACHE',
            message: res.output || 'Flushed OS DNS cache',
          });
        } catch (err) {
          getStore().appendLog({
            level: 'error',
            action: 'FLUSH_CACHE',
            message: `Tray flush failed: ${err.message}`,
          });
        }
      },
    },
    {
      label: 'Reset to ISP / DHCP',
      click: async () => {
        try {
          const res = await resetToDhcp();
          getStore().appendLog({
            level: 'info',
            action: 'DNS_RESET',
            message: 'Restored DNS to automatic ISP / DHCP (tray)',
            details: (res.commandsExecuted || []).join('\n'),
          });
          sendStateChanged();
        } catch (err) {
          getStore().appendLog({
            level: 'error',
            action: 'DNS_RESET',
            message: `Tray reset failed: ${err.message}`,
          });
        }
        rebuildTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: 'Quit DNS Changer Pro',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(`DNS Changer Pro — ${activeLabel}`);
}

function createWindow() {
  const st = getStore().load();
  const iconPath = resolveAssetPath('build', 'icon.png');

  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
  }

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 900,
    minHeight: 620,
    title: 'DNS Changer Pro',
    icon: iconPath,
    autoHideMenuBar: true,
    backgroundColor: '#070b14',
    show: isSmoke ? false : screenshotDir ? true : !st.settings.startMinimized,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  if (isSmoke) {
    runSmokeChecks(mainWindow);
  }
  if (screenshotDir) {
    runScreenshotCapture(mainWindow, screenshotDir);
  }

  if (!isSmoke && !screenshotDir && (process.env.VITE_DEV_SERVER_URL || !app.isPackaged)) {
    const devUrl = process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173';
    mainWindow.loadURL(devUrl).catch(() => {
      mainWindow.loadFile(path.join(appRoot, 'dist', 'index.html'));
    });
  } else {
    mainWindow.loadFile(path.join(appRoot, 'dist', 'index.html'));
  }

  mainWindow.on('close', (event) => {
    const currentSettings = getStore().load().settings;
    if (!isQuitting && currentSettings.minimizeToTrayOnClose && tray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

/** Headless smoke harness: only active with DNS_CHANGER_PRO_SMOKE=1. */
function runSmokeChecks(win) {
  const consoleErrors = [];
  win.webContents.on('console-message', (...args) => {
    // Electron >= 32: single event object; older: (event, level, message).
    let level;
    let message;
    if (args[0] && typeof args[0] === 'object' && 'level' in args[0]) {
      level = args[0].level;
      message = args[0].message;
    } else {
      level = args[1];
      message = args[2];
    }
    if (level === 3 || level === 'error') consoleErrors.push(String(message));
  });
  win.webContents.on('did-fail-load', (_e, code, description) => {
    consoleErrors.push(`did-fail-load ${code}: ${description}`);
  });

  const finish = (ok, extra) => {
    console.log(
      `SMOKE_RESULT ${JSON.stringify({ ok, title: win.getTitle(), consoleErrors, ...extra })}`
    );
    app.exit(ok && consoleErrors.length === 0 ? 0 : 1);
  };

  const timeout = setTimeout(() => finish(false, { error: 'smoke timeout' }), 30000);
  win.webContents.once('did-finish-load', async () => {
    try {
      // Give React a moment to mount.
      await new Promise((r) => setTimeout(r, 1200));
      const text = await win.webContents.executeJavaScript(
        'document.title + "\\n" + (document.body ? document.body.innerText.slice(0, 2000) : "")'
      );
      clearTimeout(timeout);
      finish(String(text).includes('DNS Changer Pro'), { textSample: String(text).slice(0, 300) });
    } catch (err) {
      clearTimeout(timeout);
      finish(false, { error: err.message });
    }
  });
}


/** Screenshot capture for README/demo: only with DNS_CHANGER_PRO_SCREENSHOT_DIR. Read-only + benchmark queries; never applies DNS. */
function runScreenshotCapture(win, dir) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  win.webContents.once('did-finish-load', async () => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const shot = async (name) => {
        await wait(650);
        const img = await win.webContents.capturePage();
        fs.writeFileSync(path.join(dir, name), img.toPNG());
        console.log(`SCREENSHOT ${name}`);
      };
      const click = (sel) => win.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(sel)})?.click()`);
      await wait(1800);
      await shot('home.png');
      await click('[data-testid="tab-servers"]');
      await shot('servers.png');
      await click('[data-testid="tab-benchmark"]');
      await wait(500);
      // Benchmark not auto-run for screenshots: sandboxed VMs block UDP/53.
      await wait(400);
      await shot('benchmark.png');
      await click('[data-testid="header-settings-btn"]');
      await shot('settings.png');
      console.log('SCREENSHOTS_DONE');
      app.exit(0);
    } catch (err) {
      console.error(`SCREENSHOT_FAIL ${err.message}`);
      app.exit(1);
    }
  });
}

function createTray() {
  if (isSmoke) return;
  try {
    const trayIconPath = resolveAssetPath('build', 'tray-icon.png');
    tray = new Tray(trayIconPath);
    tray.on('double-click', () => {
      if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
    });
    rebuildTrayMenu();
  } catch {
    tray = null;
  }
}

// ======================== AUTO-CONNECT & FAILOVER ========================
async function autoConnectOnStartup() {
  const st = getStore().load();
  if (!st.settings.autoConnectOnStartup || !st.lastServer?.primary) return;
  try {
    const res = await applyServer(st.lastServer, st);
    getStore().appendLog({
      level: 'success',
      action: 'DNS_APPLY',
      message: `Auto-connected to ${st.lastServer.name} (${st.lastServer.primary}) on startup`,
      details: (res.commandsExecuted || []).join('\n'),
    });
    sendStateChanged();
  } catch (err) {
    getStore().appendLog({
      level: 'error',
      action: 'DNS_APPLY',
      message: `Auto-connect on startup failed: ${err.message}`,
    });
  }
}

const FAILOVER_FALLBACKS = [
  {
    id: 'cloudflare-std', name: 'Cloudflare', primary: '1.1.1.1', secondary: '1.0.0.1',
    ipv6Primary: '2606:4700:4700::1111', ipv6Secondary: '2606:4700:4700::1001',
  },
  {
    id: 'google-std', name: 'Google', primary: '8.8.8.8', secondary: '8.8.4.4',
    ipv6Primary: '2001:4860:4860::8888', ipv6Secondary: '2001:4860:4860::8844',
  },
  {
    id: 'quad9-sec', name: 'Quad9', primary: '9.9.9.9', secondary: '149.112.112.112',
    ipv6Primary: '2620:fe::fe', ipv6Secondary: '2620:fe::9',
  },
];

async function failoverTick() {
  if (failoverRunning || isQuitting) return;
  const st = getStore().load();
  if (!st.settings.autoFailover || !st.activeServer?.primary) {
    failoverFailures = 0;
    return;
  }
  failoverRunning = true;
  try {
    const current = st.activeServer;
    const probe = await testDnsServerLatency(
      current.primary,
      st.settings.benchmarkDomain,
      st.settings.benchmarkTimeoutMs,
      3
    );
    const bad = !probe.ok || probe.latencyMs == null || probe.latencyMs > 1000;
    if (!bad) {
      failoverFailures = 0;
      return;
    }
    failoverFailures += 1;
    getStore().appendLog({
      level: 'warn',
      action: 'FAILOVER',
      message: `Active DNS ${current.name} (${current.primary}) probe failed (${failoverFailures}/2): ${
        probe.ok ? `${probe.latencyMs}ms` : probe.error || 'no answer'
      }`,
    });
    if (failoverFailures < 2) return;

    const candidates = [];
    if (current.secondary && current.secondary !== current.primary) {
      candidates.push({ ...current, primary: current.secondary, secondary: current.primary });
    }
    for (const fb of FAILOVER_FALLBACKS) {
      if (fb.primary !== current.primary) candidates.push(fb);
    }
    const seen = new Set();
    const unique = candidates.filter((c) => {
      if (seen.has(c.primary)) return false;
      seen.add(c.primary);
      return true;
    });

    const results = await Promise.all(
      unique.map(async (candidate) => ({
        candidate,
        result: await testDnsServerLatency(
          candidate.primary,
          st.settings.benchmarkDomain,
          st.settings.benchmarkTimeoutMs,
          3
        ),
      }))
    );
    const fastest = results
      .filter((r) => r.result.ok && r.result.latencyMs != null)
      .sort((a, b) => a.result.latencyMs - b.result.latencyMs)[0];

    failoverFailures = 0;
    if (!fastest) {
      getStore().appendLog({
        level: 'error',
        action: 'FAILOVER',
        message: 'Auto-failover: no fallback DNS answered; keeping current server.',
      });
      return;
    }

    const res = await applyServer(fastest.candidate);
    getStore().appendLog({
      level: 'success',
      action: 'FAILOVER',
      message: `Auto-failover switched DNS from ${current.name} (${current.primary}) to ${fastest.candidate.name} (${fastest.candidate.primary}, ${fastest.result.latencyMs}ms)`,
      details: (res.commandsExecuted || []).join('\n'),
    });
    sendStateChanged();
  } catch (err) {
    failoverFailures = 0;
    getStore().appendLog({
      level: 'error',
      action: 'FAILOVER',
      message: `Auto-failover failed: ${err.message}`,
    });
  } finally {
    failoverRunning = false;
  }
}

function restartFailoverTimer() {
  if (failoverTimer) {
    clearInterval(failoverTimer);
    failoverTimer = null;
  }
  failoverFailures = 0;
  const st = getStore().load();
  if (!st.settings.autoFailover) return;
  const intervalSec = Math.max(30, st.settings.failoverCheckIntervalSec || 60);
  failoverTimer = setInterval(() => {
    failoverTick().catch(() => {});
  }, intervalSec * 1000);
  if (typeof failoverTimer.unref === 'function') failoverTimer.unref();
}

function registerIpc() {
  ipcMain.handle('dns:platform-info', async () => getSystemPlatformInfo());
  ipcMain.handle('dns:get-adapters', async () => listNetworkAdapters());

  ipcMain.handle('dns:apply', async (_e, payload = {}) => {
    const st = getStore().load();
    const adapters =
      Array.isArray(payload.adapters) && payload.adapters.length > 0
        ? payload.adapters
        : await scopedAdapterNames(st);
    const res = await applyDnsConfiguration({
      ...payload,
      adapters,
      ipv6Mode: payload.ipv6Mode ?? st.settings.ipv6Mode,
      autoFlush: payload.autoFlush ?? st.settings.autoFlushCache,
      elevatePromptMode: payload.elevatePromptMode ?? st.settings.elevatePromptMode,
    });
    const next = getStore().load();
    const serverPayload = normalizeServerPayload(payload);
    next.activeServerId = payload.id || 'custom';
    next.lastUsedServerId = next.activeServerId;
    next.activeServer = serverPayload;
    next.lastServer = serverPayload;
    getStore().save(next);
    failoverFailures = 0;
    getStore().appendLog({
      level: 'success',
      action: 'DNS_APPLY',
      message: `Switched DNS to ${payload.name} (${payload.primary}${payload.secondary ? ` / ${payload.secondary}` : ''})`,
      details: (res.commandsExecuted || []).join('\n'),
    });
    rebuildTrayMenu();
    return res;
  });

  ipcMain.handle('dns:reset', async (_e, payload = {}) => {
    const st = getStore().load();
    const adapters =
      Array.isArray(payload.adapters) && payload.adapters.length > 0
        ? payload.adapters
        : await scopedAdapterNames(st);
    const res = await resetDnsToDhcp({
      adapters,
      autoFlush: payload.autoFlush ?? st.settings.autoFlushCache,
      elevatePromptMode: payload.elevatePromptMode ?? st.settings.elevatePromptMode,
    });
    const next = getStore().load();
    next.activeServerId = null;
    next.activeServer = null;
    getStore().save(next);
    failoverFailures = 0;
    getStore().appendLog({
      level: 'info',
      action: 'DNS_RESET',
      message: 'Restored DNS to automatic ISP / DHCP',
      details: (res.commandsExecuted || []).join('\n'),
    });
    rebuildTrayMenu();
    return res;
  });

  ipcMain.handle('dns:flush-cache', async () => {
    const st = getStore().load();
    const res = await flushOsDnsCache({ elevatePromptMode: st.settings.elevatePromptMode });
    getStore().appendLog({
      level: 'info',
      action: 'FLUSH_CACHE',
      message: res.output || 'Flushed OS DNS cache',
    });
    return res;
  });

  ipcMain.handle('dns:ping', async (_e, payload = {}) => {
    const st = getStore().load().settings;
    return testDnsServerLatency(
      payload.ip,
      payload.domain || st.benchmarkDomain,
      payload.timeoutMs ?? st.benchmarkTimeoutMs,
      payload.samples ?? 3
    );
  });

  ipcMain.handle('dns:ping-batch', async (_e, payload = {}) => {
    const st = getStore().load().settings;
    const ips = Array.isArray(payload.ips) ? payload.ips : [];
    const concurrency = 16;
    const results = new Array(ips.length);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(concurrency, ips.length) }, async () => {
      while (nextIndex < ips.length) {
        const i = nextIndex++;
        results[i] = await testDnsServerLatency(
          ips[i],
          payload.domain || st.benchmarkDomain,
          payload.timeoutMs ?? st.benchmarkTimeoutMs,
          payload.samples ?? 3
        );
      }
    });
    await Promise.all(workers);
    return results;
  });

  ipcMain.handle('dns:resolve', async (_e, { domain, dnsIp }) => resolveDomain(domain, dnsIp));

  ipcMain.handle('store:get-state', async () => getStore().load());
  ipcMain.handle('store:save-state', async (_e, state) => {
    const before = getStore().load().settings;
    const saved = getStore().save(state);
    syncStartupSetting(saved.settings);
    if (
      before.autoFailover !== saved.settings.autoFailover ||
      before.failoverCheckIntervalSec !== saved.settings.failoverCheckIntervalSec
    ) {
      restartFailoverTimer();
    }
    return saved;
  });
  ipcMain.handle('store:update-settings', async (_e, partial) => {
    const updated = getStore().updateSettings(partial);
    syncStartupSetting(updated.settings);
    restartFailoverTimer();
    getStore().appendLog({
      level: 'info',
      action: 'SETTINGS',
      message: `Updated system settings (${Object.keys(partial || {}).join(', ')})`,
    });
    return updated;
  });
  ipcMain.handle('store:append-log', async (_e, entry) => getStore().appendLog(entry));

  ipcMain.handle('git:check-updates', async (_e, opts = {}) => {
    const st = getStore().load().settings;
    return checkForGitUpdates({
      owner: opts.owner || st.gitRepoOwner,
      repo: opts.repo || st.gitRepoName,
      branch: opts.branch || st.gitBranch,
      appRoot,
    });
  });

  ipcMain.handle('git:apply-update', async (_e, opts = {}) => {
    const st = getStore().load().settings;
    const downloadsDir = app.isPackaged ? app.getPath('downloads') : undefined;
    const res = await applyGitUpdate({
      owner: opts.owner || st.gitRepoOwner,
      repo: opts.repo || st.gitRepoName,
      branch: opts.branch || st.gitBranch,
      appRoot,
      downloadsDir,
      onProgress: (prog) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('git:update-progress', prog);
        }
      },
    });
    if (res.method === 'installer-downloaded' && res.filePath) {
      await shell.openPath(res.filePath);
    }
    getStore().appendLog({
      level: res.ok ? 'success' : 'warn',
      action: 'APP_UPDATE',
      message: res.message || 'Checked app update',
    });
    return res;
  });

  ipcMain.handle('app:open-external', async (_e, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
    }
  });

  ipcMain.handle('app:relaunch', async () => {
    isQuitting = true;
    quitRestoreDone = true;
    app.relaunch();
    app.exit(0);
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    const st = getStore().load();
    syncStartupSetting(st.settings);
    registerIpc();
    createTray();
    createWindow();
    restartFailoverTimer();
    if (!isSmoke) {
      autoConnectOnStartup().catch(() => {});
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      } else if (mainWindow) {
        mainWindow.show();
      }
    });
  });
}

app.on('before-quit', (event) => {
  isQuitting = true;
  if (failoverTimer) {
    clearInterval(failoverTimer);
    failoverTimer = null;
  }
  if (quitRestoreDone || quitRestoreInProgress) return;

  let st;
  try {
    st = getStore().load();
  } catch {
    return;
  }
  if (!st.settings.restoreDhcpOnExit || !st.activeServerId) return;

  // Hold the quit until DHCP is restored, then quit for real.
  event.preventDefault();
  quitRestoreInProgress = true;
  (async () => {
    try {
      const res = await resetToDhcp(st);
      getStore().appendLog({
        level: 'info',
        action: 'DNS_RESET',
        message: 'Restored DNS to automatic ISP / DHCP on exit',
        details: (res.commandsExecuted || []).join('\n'),
      });
    } catch (err) {
      try {
        getStore().appendLog({
          level: 'error',
          action: 'DNS_RESET',
          message: `Restore DHCP on exit failed: ${err.message}`,
        });
      } catch {}
    } finally {
      quitRestoreInProgress = false;
      quitRestoreDone = true;
      app.quit();
    }
  })();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    const st = getStore().load();
    if (!st.settings.minimizeToTrayOnClose || !tray) {
      app.quit();
    }
  }
});
