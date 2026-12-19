// Never touch the host's real DNS in tests (cross-platform: set env here
// instead of in the npm script, which would need shell-specific syntax).
process.env.DNS_CHANGER_PRO_DRY_RUN = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildDnsQueryPacket,
  buildLinuxApplyCommands,
  buildLinuxResetCommands,
  buildMacApplyCommands,
  buildMacResetCommands,
  buildWindowsApplyCommands,
  buildWindowsResetCommands,
  isDryRun,
  isValidIPv4,
  isValidIPv6,
  isValidIp,
  applyDnsConfiguration,
  resetDnsToDhcp,
  getSystemPlatformInfo,
  listNetworkAdapters,
  flushOsDnsCache,
  median,
  normalizeIpv6Mode,
  parseDnsResponse,
  resolveAdapterScope,
  testDnsServerLatency,
} from '../electron/dnsEngine.js';
import {
  createStore,
  normalizeSettings,
  DEFAULT_SETTINGS,
  DEFAULT_STATE,
} from '../electron/settingsStore.js';
import {
  compareSemver,
  getLocalGitInfo,
  checkForGitUpdates,
  pickPlatformAsset,
} from '../electron/gitUpdater.js';

test('IPv4 and IPv6 validators accept valid IPs and reject unsafe inputs', () => {
  assert.equal(isValidIPv4('1.1.1.1'), true);
  assert.equal(isValidIPv4('149.112.121.10'), true);
  assert.equal(isValidIPv4('999.1.1.1'), false);
  assert.equal(isValidIPv4('1.1.1.1; rm -rf /'), false);
  assert.equal(isValidIPv6('2606:4700:4700::1111'), true);
  assert.equal(isValidIPv6('not-an-ip'), false);
  assert.equal(isValidIp('8.8.8.8'), true);
  assert.equal(isValidIp('2001:4860:4860::8888'), true);
});

test('buildDnsQueryPacket generates valid RFC 1035 DNS A query bytes', () => {
  const { txId, packet } = buildDnsQueryPacket('cloudflare.com', 0x1234);
  assert.equal(txId, 0x1234);
  assert.equal(packet.readUInt16BE(0), 0x1234);
  assert.equal(packet.readUInt16BE(2), 0x0100); // RD=1
  assert.equal(packet.readUInt16BE(4), 1); // QDCOUNT=1
  assert.ok(packet.includes(Buffer.from('cloudflare')));
  assert.ok(packet.includes(Buffer.from('com')));
});

function dnsResponseBuffer(txId, flags, ancount = 1) {
  const buf = Buffer.alloc(12);
  buf.writeUInt16BE(txId, 0);
  buf.writeUInt16BE(flags, 2);
  buf.writeUInt16BE(1, 4);
  buf.writeUInt16BE(ancount, 6);
  return buf;
}

test('parseDnsResponse validates txId, QR bit and rcode', () => {
  // Valid response: QR=1, RD+RA, rcode 0
  const ok = parseDnsResponse(dnsResponseBuffer(0x1234, 0x8180, 2), 0x1234);
  assert.deepEqual(
    { ok: ok.ok, rcode: ok.rcode, answerCount: ok.answerCount },
    { ok: true, rcode: 0, answerCount: 2 }
  );
  // Mismatched txId -> ignored
  assert.equal(parseDnsResponse(dnsResponseBuffer(0x9999, 0x8180), 0x1234), null);
  // QR bit clear (a query, not a response) -> ignored
  assert.equal(parseDnsResponse(dnsResponseBuffer(0x1234, 0x0100), 0x1234), null);
  // Too short -> ignored
  assert.equal(parseDnsResponse(Buffer.alloc(8), 0x1234), null);
  // rcode != 0 (SERVFAIL=2, NXDOMAIN=3) -> answered but not ok
  const servfail = parseDnsResponse(dnsResponseBuffer(0x1234, 0x8182, 0), 0x1234);
  assert.equal(servfail.ok, false);
  assert.equal(servfail.rcode, 2);
  const nxdomain = parseDnsResponse(dnsResponseBuffer(0x1234, 0x8183, 0), 0x1234);
  assert.equal(nxdomain.ok, false);
  assert.equal(nxdomain.rcode, 3);
});

test('median handles odd, even and empty inputs', () => {
  assert.equal(median([30, 10, 20]), 20);
  assert.equal(median([10, 20, 30, 40]), 25);
  assert.equal(median([7]), 7);
  assert.equal(median([]), null);
  assert.equal(median([null, 'x']), null);
});

test('normalizeIpv6Mode unifies modes and migrates legacy reset', () => {
  assert.equal(normalizeIpv6Mode('apply'), 'apply');
  assert.equal(normalizeIpv6Mode('ipv4-only'), 'ipv4-only');
  assert.equal(normalizeIpv6Mode('disable'), 'disable');
  assert.equal(normalizeIpv6Mode('reset'), 'ipv4-only');
  assert.equal(normalizeIpv6Mode(undefined), 'apply');
  assert.equal(normalizeIpv6Mode('bogus'), 'apply');
});

test('testDnsServerLatency reports sample shape and rejects bad IPs', async () => {
  const bad = await testDnsServerLatency('999.1.1.1', 'cloudflare.com', 500, 3);
  assert.equal(bad.ok, false);
  assert.equal(bad.answered, 0);
  assert.equal(bad.samples, 3);
  assert.equal(bad.latencyMs, null);

  // 127.0.0.1:53 usually has no resolver in CI; assert shape either way.
  const res = await testDnsServerLatency('127.0.0.1', 'cloudflare.com', 250, 2);
  assert.equal(res.samples, 2);
  assert.ok(res.answered >= 0 && res.answered <= 2);
  if (res.ok) {
    assert.ok(res.latencyMs >= 1);
    assert.ok(res.bestMs <= res.latencyMs);
    assert.ok(res.jitterMs >= 0);
  } else {
    assert.equal(typeof res.error, 'string');
  }
});

const BUILDER_ARGS = {
  adapters: ['Ethernet'],
  primary: '1.1.1.1',
  secondary: '1.0.0.1',
  ipv6Primary: '2606:4700:4700::1111',
  ipv6Secondary: '2606:4700:4700::1001',
  autoFlush: true,
};

test('Windows command builder covers all IPv6 modes and reset', () => {
  const apply = buildWindowsApplyCommands({ ...BUILDER_ARGS, ipv6Mode: 'apply' }).join('\n');
  assert.match(apply, /Enable-NetAdapterBinding.*ms_tcpip6/);
  assert.match(apply, /Set-DnsClientServerAddress.*'1\.1\.1\.1','1\.0\.0\.1'/);
  assert.match(apply, /2606:4700:4700::1111/);
  assert.match(apply, /ipconfig \/flushdns/);

  const v4only = buildWindowsApplyCommands({ ...BUILDER_ARGS, ipv6Mode: 'ipv4-only' }).join('\n');
  assert.match(v4only, /netsh interface ipv6 set dnsservers name="Ethernet" source=dhcp/);
  assert.doesNotMatch(v4only, /2606:4700/);

  const legacy = buildWindowsApplyCommands({ ...BUILDER_ARGS, ipv6Mode: 'reset' }).join('\n');
  assert.equal(legacy, v4only);

  const disable = buildWindowsApplyCommands({ ...BUILDER_ARGS, ipv6Mode: 'disable' }).join('\n');
  assert.match(disable, /Disable-NetAdapterBinding.*ms_tcpip6/);
  assert.doesNotMatch(disable, /2606:4700/);

  const reset = buildWindowsResetCommands({ adapters: ['Ethernet'], autoFlush: true }).join('\n');
  assert.match(reset, /Enable-NetAdapterBinding.*ms_tcpip6/);
  assert.match(reset, /-ResetServerAddresses/);
  assert.match(reset, /netsh interface ipv6 set dnsservers/);
});

test('macOS command builder covers all IPv6 modes and reset', () => {
  const apply = buildMacApplyCommands({ ...BUILDER_ARGS, adapters: ['Wi-Fi'], ipv6Mode: 'apply' }).join('\n');
  assert.match(apply, /networksetup -setv6automatic 'Wi-Fi'/);
  assert.match(apply, /networksetup -setdnsservers 'Wi-Fi' 1\.1\.1\.1 1\.0\.0\.1 2606:4700:4700::1111/);
  assert.match(apply, /dscacheutil -flushcache/);

  const v4only = buildMacApplyCommands({ ...BUILDER_ARGS, adapters: ['Wi-Fi'], ipv6Mode: 'ipv4-only' }).join('\n');
  assert.match(v4only, /-setdnsservers 'Wi-Fi' 1\.1\.1\.1 1\.0\.0\.1$/m);
  assert.doesNotMatch(v4only, /2606:4700/);

  const disable = buildMacApplyCommands({ ...BUILDER_ARGS, adapters: ['Wi-Fi'], ipv6Mode: 'disable' }).join('\n');
  assert.match(disable, /networksetup -setv6off 'Wi-Fi'/);
  assert.doesNotMatch(disable, /2606:4700/);

  const reset = buildMacResetCommands({ adapters: ['Wi-Fi'], autoFlush: true }).join('\n');
  assert.match(reset, /-setdnsservers 'Wi-Fi' Empty/);
  assert.match(reset, /-setv6automatic 'Wi-Fi'/);
});

test('Linux nmcli command builder covers all IPv6 modes and reset (argv arrays)', () => {
  const apply = buildLinuxApplyCommands({ ...BUILDER_ARGS, adapters: ['Wired connection 1'], ipv6Mode: 'apply', backend: 'nmcli' });
  assert.ok(apply.every((c) => Array.isArray(c)));
  const modify = apply[0];
  assert.deepEqual(modify.slice(0, 4), ['nmcli', 'connection', 'modify', 'Wired connection 1']);
  assert.ok(modify.includes('ipv4.dns') && modify.includes('1.1.1.1 1.0.0.1'));
  assert.ok(modify.includes('ipv4.ignore-auto-dns') && modify.includes('yes'));
  assert.ok(modify.includes('ipv6.dns') && modify.includes('2606:4700:4700::1111 2606:4700:4700::1001'));
  assert.ok(modify.includes('ipv6.method') && modify.includes('auto'));
  assert.deepEqual(apply[1], ['nmcli', 'connection', 'up', 'Wired connection 1']);
  assert.deepEqual(apply.at(-1), ['resolvectl', 'flush-caches']);

  const v4only = buildLinuxApplyCommands({ ...BUILDER_ARGS, adapters: ['eth0-conn'], ipv6Mode: 'ipv4-only', backend: 'nmcli' })[0];
  const v6DnsIdx = v4only.indexOf('ipv6.dns');
  assert.equal(v4only[v6DnsIdx + 1], '');
  assert.equal(v4only[v4only.indexOf('ipv6.ignore-auto-dns') + 1], 'yes');
  assert.equal(v4only[v4only.indexOf('ipv6.method') + 1], 'auto');

  const disable = buildLinuxApplyCommands({ ...BUILDER_ARGS, adapters: ['eth0-conn'], ipv6Mode: 'disable', backend: 'nmcli' })[0];
  assert.equal(disable[disable.indexOf('ipv6.method') + 1], 'ignore');

  const reset = buildLinuxResetCommands({ adapters: ['eth0-conn'], backend: 'nmcli', autoFlush: true });
  const resetModify = reset[0];
  assert.equal(resetModify[resetModify.indexOf('ipv4.dns') + 1], '');
  assert.equal(resetModify[resetModify.indexOf('ipv4.ignore-auto-dns') + 1], 'no');
  assert.equal(resetModify[resetModify.indexOf('ipv6.dns') + 1], '');
  assert.equal(resetModify[resetModify.indexOf('ipv6.ignore-auto-dns') + 1], 'no');
  assert.equal(resetModify[resetModify.indexOf('ipv6.method') + 1], 'auto');
  assert.deepEqual(reset[1], ['nmcli', 'connection', 'up', 'eth0-conn']);
});

test('Linux resolvectl command builder covers modes, reset, and honest disable error', () => {
  const apply = buildLinuxApplyCommands({ ...BUILDER_ARGS, adapters: ['eth0'], ipv6Mode: 'apply', backend: 'resolvectl' });
  assert.deepEqual(apply[0], ['resolvectl', 'dns', 'eth0', '1.1.1.1', '1.0.0.1', '2606:4700:4700::1111', '2606:4700:4700::1001']);
  assert.deepEqual(apply[1], ['resolvectl', 'default-route', 'eth0', 'true']);
  assert.deepEqual(apply.at(-1), ['resolvectl', 'flush-caches']);

  const v4only = buildLinuxApplyCommands({ ...BUILDER_ARGS, adapters: ['eth0'], ipv6Mode: 'ipv4-only', backend: 'resolvectl' });
  assert.deepEqual(v4only[0], ['resolvectl', 'dns', 'eth0', '1.1.1.1', '1.0.0.1']);

  assert.throws(
    () => buildLinuxApplyCommands({ ...BUILDER_ARGS, adapters: ['eth0'], ipv6Mode: 'disable', backend: 'resolvectl' }),
    /cannot disable IPv6|needs NetworkManager/
  );

  const reset = buildLinuxResetCommands({ adapters: ['eth0'], backend: 'resolvectl' });
  assert.deepEqual(reset[0], ['resolvectl', 'revert', 'eth0']);
});

test('resolveAdapterScope resolves primary, connected and selected scopes', () => {
  const adapters = [
    { name: 'Wi-Fi', status: 'Connected', isPrimary: true },
    { name: 'Ethernet', status: 'Connected', isPrimary: false },
    { name: 'USB LAN', status: 'Disconnected', isPrimary: false },
  ];
  assert.deepEqual(resolveAdapterScope({ adapterScope: 'primary' }, adapters), ['Wi-Fi']);
  assert.deepEqual(resolveAdapterScope({ adapterScope: 'connected' }, adapters), ['Wi-Fi', 'Ethernet']);
  assert.deepEqual(
    resolveAdapterScope({ adapterScope: 'selected', selectedAdapters: ['Ethernet', 'Gone'] }, adapters),
    ['Ethernet']
  );
  assert.deepEqual(
    resolveAdapterScope({ adapterScope: 'selected', selectedAdapters: [] }, adapters),
    ['Wi-Fi', 'Ethernet']
  );
  assert.deepEqual(
    resolveAdapterScope({ adapterScope: 'selected', selectedAdapters: ['Gone'] }, adapters),
    []
  );
  // No connected adapters: connected scope falls back to the primary adapter.
  const allDown = adapters.map((a) => ({ ...a, status: 'Disconnected' }));
  assert.deepEqual(resolveAdapterScope({ adapterScope: 'connected' }, allDown), ['Wi-Fi']);
  assert.deepEqual(resolveAdapterScope({ adapterScope: 'primary' }, []), []);
});

test('DNS server directory covers all 6 world regions with valid IPs and ISO country codes', () => {
  const tsSource = fs.readFileSync(path.resolve('src/data/dnsServers.ts'), 'utf8');
  const expectedRegions = [
    'Global',
    'North America',
    'South America',
    'Europe',
    'Asia-Pacific',
    'Middle East & Africa',
  ];
  for (const region of expectedRegions) {
    assert.ok(tsSource.includes(`region: '${region}'`), `Missing region: ${region}`);
  }
  const primaryMatches = [...tsSource.matchAll(/primary:\s*'([^']+)'/g)].map((m) => m[1]);
  const secondaryMatches = [...tsSource.matchAll(/secondary:\s*'([^']+)'/g)].map((m) => m[1]);
  const countryMatches = [...tsSource.matchAll(/countryCode:\s*'([^']+)'/g)].map((m) => m[1]);

  assert.ok(primaryMatches.length >= 35, `Expected at least 35 servers, got ${primaryMatches.length}`);
  for (const ip of primaryMatches) {
    assert.equal(isValidIPv4(ip), true, `Invalid primary IPv4 in catalog: ${ip}`);
  }
  for (const ip of secondaryMatches) {
    assert.equal(isValidIPv4(ip), true, `Invalid secondary IPv4 in catalog: ${ip}`);
  }
  for (const code of countryMatches) {
    assert.match(code, /^[A-Z]{2}$/, `Invalid country code: ${code}`);
  }
});

test('settingsStore persists settings and logs accurately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dns-changer-pro-store-'));
  try {
    const store = createStore(tmpDir);
    const initial = store.load();
    assert.equal(initial.settings.autoFlushCache, DEFAULT_SETTINGS.autoFlushCache);
    assert.equal(initial.activeServer, null);
    assert.equal(initial.lastServer, null);

    const updated = store.updateSettings({ theme: 'midnight', ipv6Mode: 'disable' });
    assert.equal(updated.settings.theme, 'midnight');
    assert.equal(updated.settings.ipv6Mode, 'disable');

    store.appendLog({ level: 'success', action: 'TEST', message: 'Unit test log' });
    const reloaded = store.load();
    assert.equal(reloaded.logs.length, 1);
    assert.equal(reloaded.logs[0].action, 'TEST');
    // Atomic write leaves no tmp files behind.
    assert.deepEqual(fs.readdirSync(tmpDir), ['config.json']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeSettings sanitizes enums, clamps numbers and validates domain', () => {
  const s = normalizeSettings({
    theme: 'neon',
    adapterScope: 'everything',
    ipv6Mode: 'reset',
    elevatePromptMode: 'never',
    benchmarkTimeoutMs: 99999,
    failoverCheckIntervalSec: 5,
    benchmarkDomain: 'not a domain!',
    selectedAdapters: ['Wi-Fi', 42, 'Wi-Fi', '  Ethernet '],
    autoFailover: 'yes',
    gitRepoName: 'Dns-Change-Supreme',
  });
  assert.equal(s.theme, 'dark');
  assert.equal(s.adapterScope, 'connected');
  assert.equal(s.ipv6Mode, 'ipv4-only');
  assert.equal(s.elevatePromptMode, 'on-demand');
  assert.equal(s.benchmarkTimeoutMs, 5000);
  assert.equal(s.failoverCheckIntervalSec, 30);
  assert.equal(s.benchmarkDomain, 'cloudflare.com');
  assert.deepEqual(s.selectedAdapters, ['Wi-Fi', 'Ethernet']);
  assert.equal(s.autoFailover, false);
  assert.equal(s.gitRepoName, 'Dns-Changer-Pro');

  const low = normalizeSettings({ benchmarkTimeoutMs: 10, failoverCheckIntervalSec: 99999 });
  assert.equal(low.benchmarkTimeoutMs, 400);
  assert.equal(low.failoverCheckIntervalSec, 3600);
  assert.equal(normalizeSettings({ benchmarkDomain: 'Example.COM' }).benchmarkDomain, 'example.com');
  assert.equal(normalizeSettings(null).theme, DEFAULT_SETTINGS.theme);
  assert.equal(DEFAULT_STATE.activeServer, null);
  assert.equal(DEFAULT_STATE.lastServer, null);
});

test('settingsStore normalizes corrupt persisted state on load and save', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dns-changer-pro-corrupt-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'config.json'),
      JSON.stringify({
        settings: { theme: 'bogus', benchmarkTimeoutMs: -5, ipv6Mode: 'reset' },
        favorites: 'nope',
        activeServer: { id: 'x', name: 'X', primary: '999.1.1.1' },
        lastServer: { id: 'cf', name: 'Cloudflare', primary: '1.1.1.1', secondary: 'bad' },
        logs: 'nope',
      })
    );
    const store = createStore(tmpDir);
    const loaded = store.load();
    assert.equal(loaded.settings.theme, 'dark');
    assert.equal(loaded.settings.benchmarkTimeoutMs, 400);
    assert.equal(loaded.settings.ipv6Mode, 'ipv4-only');
    assert.ok(Array.isArray(loaded.favorites));
    assert.equal(loaded.activeServer, null); // invalid primary dropped
    assert.equal(loaded.lastServer.primary, '1.1.1.1');
    assert.equal(loaded.lastServer.secondary, ''); // invalid secondary cleared
    assert.deepEqual(loaded.logs, []);

    const saved = store.save({ settings: { failoverCheckIntervalSec: 1 } });
    assert.equal(saved.settings.failoverCheckIntervalSec, 30);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8')).settings.failoverCheckIntervalSec, 30);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pickPlatformAsset picks per platform/arch and never crosses platforms', () => {
  const assets = [
    { name: 'DNS-Changer-Pro-Setup-2.2.0-x64.exe' },
    { name: 'DNS-Changer-Pro-Setup-2.2.0-arm64.exe' },
    { name: 'DNS-Changer-Pro-Portable-2.2.0-x64.exe' },
    { name: 'DNS-Changer-Pro-2.2.0-arm64.dmg' },
    { name: 'DNS-Changer-Pro-2.2.0-x64.dmg' },
    { name: 'DNS-Changer-Pro-2.2.0-arm64.zip' },
    { name: 'DNS-Changer-Pro-2.2.0-x64.AppImage' },
    { name: 'DNS-Changer-Pro-2.2.0-arm64.AppImage' },
    { name: 'DNS-Changer-Pro-2.2.0-x64.deb' },
    { name: 'latest.yml' },
  ];
  assert.equal(pickPlatformAsset(assets, 'win32', 'x64').name, 'DNS-Changer-Pro-Setup-2.2.0-x64.exe');
  assert.equal(pickPlatformAsset(assets, 'win32', 'arm64').name, 'DNS-Changer-Pro-Setup-2.2.0-arm64.exe');
  assert.equal(pickPlatformAsset(assets, 'darwin', 'arm64').name, 'DNS-Changer-Pro-2.2.0-arm64.dmg');
  assert.equal(pickPlatformAsset(assets, 'darwin', 'x64').name, 'DNS-Changer-Pro-2.2.0-x64.dmg');
  assert.equal(pickPlatformAsset(assets, 'linux', 'x64').name, 'DNS-Changer-Pro-2.2.0-x64.AppImage');
  assert.equal(pickPlatformAsset(assets, 'linux', 'arm64').name, 'DNS-Changer-Pro-2.2.0-arm64.AppImage');

  // deb fallback, incl. amd64 naming for x64
  assert.equal(
    pickPlatformAsset([{ name: 'app_2.2.0_amd64.deb' }, { name: 'app_2.2.0_arm64.deb' }], 'linux', 'x64').name,
    'app_2.2.0_amd64.deb'
  );
  // Wrong-arch AppImage must not beat a correct-arch deb
  assert.equal(
    pickPlatformAsset(
      [{ name: 'DNS-Changer-Pro-2.2.0-arm64.AppImage' }, { name: 'DNS-Changer-Pro-2.2.0-x64.deb' }],
      'linux',
      'x64'
    ).name,
    'DNS-Changer-Pro-2.2.0-x64.deb'
  );
  // Never an exe on linux/mac, never a dmg/AppImage on windows
  assert.equal(pickPlatformAsset([{ name: 'DNS-Changer-Pro-Setup-2.2.0-x64.exe' }], 'linux', 'x64'), null);
  assert.equal(pickPlatformAsset([{ name: 'DNS-Changer-Pro-Setup-2.2.0-x64.exe' }], 'darwin', 'x64'), null);
  assert.equal(pickPlatformAsset([{ name: 'DNS-Changer-Pro-2.2.0-x64.dmg' }], 'win32', 'x64'), null);
  assert.equal(pickPlatformAsset([], 'linux', 'x64'), null);
  assert.equal(pickPlatformAsset(assets, 'freebsd', 'x64'), null);
});

test('gitUpdater compares semver and checks Makerxm800/Dns-Changer-Pro', async () => {
  assert.equal(compareSemver('v2.2.0', '2.1.0'), 1);
  assert.equal(compareSemver('2.2.0', '2.2.0'), 0);
  assert.equal(compareSemver('1.9.5', '2.2.0'), -1);

  const local = await getLocalGitInfo(process.cwd());
  assert.equal(local.version, '2.2.0');
  assert.equal(local.isGitRepo, true);
  assert.ok(local.localSha && local.localSha.length === 40);

  const remote = await checkForGitUpdates({
    owner: 'Makerxm800',
    repo: 'Dns-Changer-Pro',
    branch: 'main',
    appRoot: process.cwd(),
  });
  assert.equal(remote.version, '2.2.0');
  if (remote.ok) {
    assert.ok(remote.latestVersion);
    assert.equal(typeof remote.updateAvailable, 'boolean');
  } else {
    // Offline / rate-limited CI: structured error is acceptable.
    assert.equal(typeof remote.error, 'string');
  }
});

test('dry-run apply/reset/flush report commands and execute nothing', async () => {
  assert.equal(isDryRun(), true);
  await assert.rejects(
    () => applyDnsConfiguration({ id: 'bad', name: 'Bad', primary: '999.999.1.1', adapters: ['Ethernet'] }),
    /Invalid Primary IPv4/
  );
  await assert.rejects(
    () =>
      applyDnsConfiguration({
        id: 'bad6', name: 'Bad6', primary: '1.1.1.1', ipv6Primary: 'not-ipv6', adapters: ['Ethernet'],
      }),
    /Invalid Primary IPv6/
  );
  await assert.rejects(
    () =>
      applyDnsConfiguration({
        id: 'bad6b', name: 'Bad6b', primary: '1.1.1.1', ipv6Secondary: '1.2.3.4', adapters: ['Ethernet'],
      }),
    /Invalid Secondary IPv6/
  );

  const applied = await applyDnsConfiguration({
    id: 'cloudflare-std',
    name: 'Cloudflare',
    primary: '1.1.1.1',
    secondary: '1.0.0.1',
    ipv6Primary: '2606:4700:4700::1111',
    adapters: ['Ethernet'],
    ipv6Mode: 'apply',
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.mode, 'dry-run');
  assert.deepEqual(applied.appliedTo, ['Ethernet']);
  assert.ok(applied.commandsExecuted.length > 0);
  assert.ok(applied.commandsExecuted.every((c) => c.startsWith('[dry-run] ')));
  assert.ok(applied.commandsExecuted.join('\n').includes('1.1.1.1'));

  const reset = await resetDnsToDhcp({ adapters: ['Ethernet'] });
  assert.equal(reset.ok, true);
  assert.equal(reset.mode, 'dry-run');
  assert.ok(reset.commandsExecuted.every((c) => c.startsWith('[dry-run] ')));

  const flushed = await flushOsDnsCache();
  assert.equal(flushed.ok, true);
  assert.equal(flushed.mode, 'dry-run');
  assert.match(flushed.output, /\[dry-run\]/);
});

test('Desktop engine and preload bridge expose complete platform, adapter, and store lifecycle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dns-changer-pro-desktop-'));
  try {
    const plat = await getSystemPlatformInfo();
    assert.ok(plat.platform);
    assert.ok(plat.osLabel);
    assert.equal(plat.mode, 'dry-run');
    assert.equal(plat.dryRun, true);

    const adaptersRes = await listNetworkAdapters();
    assert.equal(adaptersRes.ok, true);
    assert.ok(Array.isArray(adaptersRes.adapters));
    for (const adapter of adaptersRes.adapters) {
      assert.equal(typeof adapter.name, 'string');
      assert.ok(adapter.ipAddress === '—' || isValidIp(adapter.ipAddress));
      // No fabricated placeholder adapter from the old simulation mode.
      assert.ok(!(adapter.ipAddress === '192.168.1.42' && adapter.macAddress === 'A4:83:E7:2F:11:90'));
    }

    const store = createStore(tmpDir);
    const state = store.load();
    state.activeServerId = 'quad9-sec';
    state.activeServer = { id: 'quad9-sec', name: 'Quad9', primary: '9.9.9.9', secondary: '149.112.112.112' };
    state.lastServer = state.activeServer;
    store.save(state);
    assert.equal(store.load().activeServerId, 'quad9-sec');
    assert.equal(store.load().lastServer.primary, '9.9.9.9');

    const preloadSource = fs.readFileSync(path.resolve('electron/preload.cjs'), 'utf8');
    for (const method of [
      'getPlatformInfo', 'getAdapters', 'applyDns', 'resetDns', 'onUpdateProgress', 'onStateChanged',
    ]) {
      assert.ok(preloadSource.includes(method), `Missing preload method: ${method}`);
    }
    assert.ok(preloadSource.includes('dns:state-changed'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
