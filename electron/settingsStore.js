import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SETTINGS = {
  // General & Startup
  launchOnStartup: false,
  startMinimized: false,
  minimizeToTrayOnClose: true,
  autoConnectOnStartup: false,
  restoreDhcpOnExit: false,

  // System & Network
  adapterScope: 'connected', // 'primary' | 'connected' | 'selected'
  selectedAdapters: [],
  autoFlushCache: true,
  ipv6Mode: 'apply', // 'apply' | 'ipv4-only' | 'disable' (legacy 'reset' -> 'ipv4-only')
  benchmarkDomain: 'cloudflare.com',
  benchmarkTimeoutMs: 1800,
  elevatePromptMode: 'on-demand', // 'on-demand' | 'always'

  // Safety & Failover
  confirmBeforeReset: true,
  autoFailover: false,
  failoverCheckIntervalSec: 60,

  // Appearance
  theme: 'dark', // 'dark' | 'midnight' | 'light'
  compactCards: false,
  showIpv6InList: true,
  defaultRegion: 'All',

  // App Updates
  gitRepoOwner: 'Makerxm800',
  gitRepoName: 'Dns-Changer-Pro',
  gitBranch: 'main',
  autoCheckUpdates: true,
};

export const DEFAULT_STATE = {
  settings: DEFAULT_SETTINGS,
  favorites: ['cloudflare-std', 'google-std', 'quad9-sec', 'adguard-def', 'cira-private', 'mullvad-std'],
  customServers: [],
  activeServerId: null,
  lastUsedServerId: null,
  // Full payload of the currently applied / last applied server, so
  // auto-connect-on-startup and auto-failover know what to (re-)apply.
  activeServer: null,
  lastServer: null,
  logs: [],
};

const HOSTNAME_RE =
  /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

function boolOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function stringOr(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function enumOr(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function stringArray(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Sanitizes a settings object: unknown/invalid values fall back to defaults,
 * numeric values are clamped, legacy values are migrated. Always returns a
 * complete settings object.
 */
export function normalizeSettings(input) {
  const s = input && typeof input === 'object' ? input : {};
  const d = DEFAULT_SETTINGS;

  let ipv6Mode = s.ipv6Mode;
  if (ipv6Mode === 'reset') ipv6Mode = 'ipv4-only'; // legacy v2.1 value
  ipv6Mode = enumOr(ipv6Mode, ['apply', 'ipv4-only', 'disable'], d.ipv6Mode);

  const benchmarkDomain =
    typeof s.benchmarkDomain === 'string' && HOSTNAME_RE.test(s.benchmarkDomain.trim())
      ? s.benchmarkDomain.trim().toLowerCase()
      : d.benchmarkDomain;

  // Migrate renamed repo automatically if user had previous v2.0.0 config
  let gitRepoName = stringOr(s.gitRepoName, d.gitRepoName);
  if (gitRepoName === 'Dns-Change-Supreme') gitRepoName = 'Dns-Changer-Pro';

  return {
    launchOnStartup: boolOr(s.launchOnStartup, d.launchOnStartup),
    startMinimized: boolOr(s.startMinimized, d.startMinimized),
    minimizeToTrayOnClose: boolOr(s.minimizeToTrayOnClose, d.minimizeToTrayOnClose),
    autoConnectOnStartup: boolOr(s.autoConnectOnStartup, d.autoConnectOnStartup),
    restoreDhcpOnExit: boolOr(s.restoreDhcpOnExit, d.restoreDhcpOnExit),

    adapterScope: enumOr(s.adapterScope, ['primary', 'connected', 'selected'], d.adapterScope),
    selectedAdapters: stringArray(s.selectedAdapters),
    autoFlushCache: boolOr(s.autoFlushCache, d.autoFlushCache),
    ipv6Mode,
    benchmarkDomain,
    benchmarkTimeoutMs: clampInt(s.benchmarkTimeoutMs, 400, 5000, d.benchmarkTimeoutMs),
    elevatePromptMode: enumOr(s.elevatePromptMode, ['on-demand', 'always'], d.elevatePromptMode),

    confirmBeforeReset: boolOr(s.confirmBeforeReset, d.confirmBeforeReset),
    autoFailover: boolOr(s.autoFailover, d.autoFailover),
    failoverCheckIntervalSec: clampInt(
      s.failoverCheckIntervalSec,
      30,
      3600,
      d.failoverCheckIntervalSec
    ),

    theme: enumOr(s.theme, ['dark', 'midnight', 'light'], d.theme),
    compactCards: boolOr(s.compactCards, d.compactCards),
    showIpv6InList: boolOr(s.showIpv6InList, d.showIpv6InList),
    defaultRegion: stringOr(s.defaultRegion, d.defaultRegion),

    gitRepoOwner: stringOr(s.gitRepoOwner, d.gitRepoOwner),
    gitRepoName,
    gitBranch: stringOr(s.gitBranch, d.gitBranch),
    autoCheckUpdates: boolOr(s.autoCheckUpdates, d.autoCheckUpdates),
  };
}

/**
 * Sanitizes a stored server payload ({id,name,primary,secondary,
 * ipv6Primary,ipv6Secondary}). Returns null when there is no usable primary.
 */
export function normalizeServerPayload(input) {
  if (!input || typeof input !== 'object') return null;
  const primary = typeof input.primary === 'string' ? input.primary.trim() : '';
  if (!net.isIPv4(primary)) return null;
  const clean = (v, check) =>
    typeof v === 'string' && check(v.trim()) ? v.trim() : '';
  return {
    id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : 'custom',
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : primary,
    primary,
    secondary: clean(input.secondary, (v) => net.isIPv4(v)),
    ipv6Primary: clean(input.ipv6Primary, (v) => net.isIPv6(v)),
    ipv6Secondary: clean(input.ipv6Secondary, (v) => net.isIPv6(v)),
  };
}

export function normalizeState(input) {
  const s = input && typeof input === 'object' ? input : {};
  const idOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    settings: normalizeSettings(s.settings),
    favorites: Array.isArray(s.favorites)
      ? stringArray(s.favorites)
      : [...DEFAULT_STATE.favorites],
    customServers: Array.isArray(s.customServers)
      ? s.customServers.filter((c) => c && typeof c === 'object')
      : [],
    activeServerId: idOrNull(s.activeServerId),
    lastUsedServerId: idOrNull(s.lastUsedServerId),
    activeServer: normalizeServerPayload(s.activeServer),
    lastServer: normalizeServerPayload(s.lastServer),
    logs: Array.isArray(s.logs)
      ? s.logs.filter((l) => l && typeof l === 'object').slice(0, 200)
      : [],
  };
}

export function createStore(storageDir) {
  const dir = storageDir || path.join(os.homedir(), '.dns-changer-pro');
  const filePath = path.join(dir, 'config.json');

  function ensureDir() {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  function load() {
    ensureDir();
    try {
      if (!fs.existsSync(filePath)) {
        const initial = normalizeState(structuredClone(DEFAULT_STATE));
        save(initial);
        return initial;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      return normalizeState(JSON.parse(raw));
    } catch {
      return normalizeState(structuredClone(DEFAULT_STATE));
    }
  }

  function save(data) {
    ensureDir();
    const safe = normalizeState(data);
    // Atomic write: tmp file in the same directory, then rename over.
    const tmpPath = path.join(
      dir,
      `.config.json.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    fs.writeFileSync(tmpPath, JSON.stringify(safe, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
    return safe;
  }

  function updateSettings(partial) {
    const current = load();
    current.settings = { ...current.settings, ...(partial || {}) };
    return save(current);
  }

  function appendLog(entry) {
    const current = load();
    const logItem = {
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level: entry?.level || 'info',
      action: entry?.action || 'SYSTEM',
      message: entry?.message || '',
      details: entry?.details || '',
    };
    current.logs = [logItem, ...current.logs].slice(0, 200);
    save(current);
    return logItem;
  }

  return { filePath, load, save, updateSettings, appendLog };
}
