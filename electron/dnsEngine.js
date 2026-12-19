import { execFile, exec } from 'node:child_process';
import { promisify } from 'node:util';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export function isValidIPv4(ip) {
  return typeof ip === 'string' && net.isIPv4(ip.trim());
}

export function isValidIPv6(ip) {
  return typeof ip === 'string' && net.isIPv6(ip.trim());
}

export function isValidIp(ip) {
  return isValidIPv4(ip) || isValidIPv6(ip);
}

/** Dry-run mode: build and report commands, execute nothing that changes DNS. */
export function isDryRun() {
  const v = process.env.DNS_CHANGER_PRO_DRY_RUN;
  return v === '1' || v === 'true';
}

/** Unified IPv6 modes: 'apply' | 'ipv4-only' | 'disable'. Legacy 'reset' -> 'ipv4-only'. */
export function normalizeIpv6Mode(mode) {
  if (mode === 'reset') return 'ipv4-only';
  if (mode === 'apply' || mode === 'ipv4-only' || mode === 'disable') return mode;
  return 'apply';
}

export function normalizeElevatePromptMode(mode) {
  return mode === 'always' ? 'always' : 'on-demand';
}

function sanitizeAdapterName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('Invalid network adapter name');
  }
  const cleaned = name.trim();
  if (/[\r\n`$;&|<>"']/.test(cleaned)) {
    // Single quote is allowed on macOS service names only via escaping in the
    // mac builder; reject it here to keep every shell path safe. macOS default
    // service names never contain quotes.
    if (/[\r\n`$;&|<>"]/.test(cleaned)) {
      throw new Error(`Unsafe characters in adapter name: ${cleaned}`);
    }
  }
  return cleaned;
}

function adapterNames(adapters) {
  if (!Array.isArray(adapters)) return [];
  return adapters
    .map((a) => (typeof a === 'string' ? a : a?.name))
    .filter((n) => typeof n === 'string' && n.trim())
    .map((n) => sanitizeAdapterName(n));
}

function validList(values, check) {
  return (values || []).filter((v) => typeof v === 'string' && check(v.trim())).map((v) => v.trim());
}

/**
 * Resolves which adapter names a settings scope targets.
 * settings: { adapterScope: 'primary'|'connected'|'selected', selectedAdapters: string[] }
 * (a bare scope string is also accepted). adapters: adapter objects or names.
 */
export function resolveAdapterScope(settings, adapters) {
  const scope =
    typeof settings === 'string' ? settings : settings?.adapterScope || 'connected';
  const selected = Array.isArray(settings?.selectedAdapters) ? settings.selectedAdapters : [];
  const list = (Array.isArray(adapters) ? adapters : []).map((a) =>
    typeof a === 'string' ? { name: a, status: 'Connected', isPrimary: false } : a
  );
  const names = list.map((a) => a.name).filter(Boolean);
  if (names.length === 0) return [];

  const primary =
    list.find((a) => a.isPrimary) || list.find((a) => a.status === 'Connected') || list[0];
  const connected = list.filter((a) => a.status === 'Connected').map((a) => a.name);

  if (scope === 'primary') return [primary.name];
  if (scope === 'selected') {
    if (selected.length === 0) return connected.length > 0 ? connected : [primary.name];
    // Only adapters that still exist; empty means the selection is gone and
    // the caller must surface that instead of silently touching others.
    return selected.filter((n) => names.includes(n));
  }
  // 'connected' (default)
  return connected.length > 0 ? connected : [primary.name];
}

// ======================== BENCHMARK ========================

/** Builds an RFC 1035 DNS wire-format query packet (Type A, Class IN). */
export function buildDnsQueryPacket(domain = 'cloudflare.com', txId = Math.floor(Math.random() * 65535)) {
  const cleanDomain = String(domain || 'cloudflare.com').replace(/\.+$/, '');
  const labels = cleanDomain.split('.').filter(Boolean);
  const qnameParts = [];
  for (const label of labels) {
    const buf = Buffer.from(label, 'utf8');
    if (buf.length > 63) throw new Error('Domain label too long');
    qnameParts.push(Buffer.from([buf.length]), buf);
  }
  qnameParts.push(Buffer.from([0]));
  const qname = Buffer.concat(qnameParts);

  const header = Buffer.alloc(12);
  header.writeUInt16BE(txId & 0xffff, 0);
  header.writeUInt16BE(0x0100, 2); // Standard query with RD=1
  header.writeUInt16BE(1, 4); // QDCOUNT = 1
  header.writeUInt16BE(0, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);

  const questionTail = Buffer.alloc(4);
  questionTail.writeUInt16BE(1, 0); // QTYPE = A (1)
  questionTail.writeUInt16BE(1, 2); // QCLASS = IN (1)

  return { txId: txId & 0xffff, packet: Buffer.concat([header, qname, questionTail]) };
}

/**
 * Validates a DNS response packet against the query transaction id.
 * Returns null for packets that must be ignored (too short, txId mismatch,
 * or QR bit clear = not a response). Otherwise returns
 * { ok, rcode, answerCount, txId, flags } where ok is rcode === 0.
 */
export function parseDnsResponse(msg, expectedTxId) {
  if (!Buffer.isBuffer(msg) || msg.length < 12) return null;
  const txId = msg.readUInt16BE(0);
  if (expectedTxId != null && txId !== (expectedTxId & 0xffff)) return null;
  const flags = msg.readUInt16BE(2);
  if ((flags & 0x8000) === 0) return null; // QR bit: not a response
  const rcode = flags & 0x0f;
  return {
    ok: rcode === 0,
    rcode,
    answerCount: msg.readUInt16BE(6),
    txId,
    flags,
  };
}

export function median(values) {
  const nums = (values || []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function probeDnsOnce(ip, domain, timeoutMs) {
  return new Promise((resolve) => {
    const family = net.isIPv6(ip) ? 'udp6' : 'udp4';
    let socket;
    try {
      socket = dgram.createSocket(family);
    } catch (err) {
      resolve({ answered: false, ok: false, latencyMs: null, error: err.message });
      return;
    }

    let txId;
    let packet;
    try {
      ({ txId, packet } = buildDnsQueryPacket(domain));
    } catch (err) {
      try { socket.close(); } catch {}
      resolve({ answered: false, ok: false, latencyMs: null, error: err.message });
      return;
    }

    let settled = false;
    const start = process.hrtime.bigint();
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ answered: false, ok: false, latencyMs: null, error: 'Timeout' });
    }, timeoutMs);

    socket.on('error', (err) => {
      finish({ answered: false, ok: false, latencyMs: null, error: err.code || err.message });
    });
    socket.on('message', (msg) => {
      const parsed = parseDnsResponse(msg, txId);
      if (!parsed) return; // mismatched / non-response packet: keep waiting
      const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
      finish({
        answered: true,
        ok: parsed.ok,
        latencyMs: Math.max(1, Math.round(elapsedMs)),
        rcode: parsed.rcode,
        answerCount: parsed.answerCount,
        ...(parsed.ok ? {} : { error: `DNS rcode ${parsed.rcode}` }),
      });
    });
    socket.send(packet, 53, ip, (err) => {
      if (err) finish({ answered: false, ok: false, latencyMs: null, error: err.code || err.message });
    });
  });
}

/**
 * Measures real UDP port 53 DNS latency with `samples` sequential probes.
 * latencyMs is the median of successful probes; bestMs/jitterMs/answered
 * describe the sample set. rcode != 0 answers count as answered but not ok.
 */
export async function testDnsServerLatency(ip, domain = 'cloudflare.com', timeoutMs = 1800, samples = 3) {
  const sampleCount = Math.min(10, Math.max(1, Math.round(samples) || 1));
  const timeout = Math.min(10000, Math.max(100, Math.round(timeoutMs) || 1800));
  if (!isValidIp(ip)) {
    return {
      ok: false, ip, latencyMs: null, bestMs: null, jitterMs: null,
      answered: 0, samples: sampleCount, error: 'Invalid IP address',
    };
  }

  const probes = [];
  for (let i = 0; i < sampleCount; i++) {
    probes.push(await probeDnsOnce(ip.trim(), domain || 'cloudflare.com', timeout));
  }
  const answeredProbes = probes.filter((p) => p.answered);
  const okLatencies = probes.filter((p) => p.ok).map((p) => p.latencyMs);
  const answeredLatencies = answeredProbes.map((p) => p.latencyMs);
  const lastRcode = [...answeredProbes].reverse().find((p) => p.rcode != null)?.rcode;
  const ok = okLatencies.length > 0;
  const latencyPool = ok ? okLatencies : answeredLatencies;

  return {
    ok,
    ip,
    latencyMs: latencyPool.length > 0 ? Math.round(median(latencyPool)) : null,
    bestMs: latencyPool.length > 0 ? Math.min(...latencyPool) : null,
    jitterMs:
      latencyPool.length > 1 ? Math.max(...latencyPool) - Math.min(...latencyPool) : latencyPool.length === 1 ? 0 : null,
    answered: answeredProbes.length,
    samples: sampleCount,
    ...(lastRcode != null ? { rcode: lastRcode } : {}),
    ...(ok
      ? {}
      : {
          error:
            answeredProbes.length > 0
              ? `DNS rcode ${lastRcode}`
              : probes.find((p) => p.error)?.error || 'Timeout',
        }),
  };
}

/** Resolves a domain using a specific DNS server (or system default if omitted). */
export async function resolveDomain(domain, dnsIp) {
  const cleanDomain = (domain || 'example.com').trim();
  const start = process.hrtime.bigint();
  try {
    const resolver = new dns.promises.Resolver({ timeout: 3000, tries: 1 });
    if (dnsIp && isValidIp(dnsIp)) {
      resolver.setServers([dnsIp]);
    }
    const addresses = await resolver.resolve4(cleanDomain);
    const latencyMs = Math.max(1, Math.round(Number(process.hrtime.bigint() - start) / 1e6));
    return { ok: true, domain: cleanDomain, dnsIp: dnsIp || 'System', addresses, latencyMs };
  } catch (err) {
    const latencyMs = Math.max(1, Math.round(Number(process.hrtime.bigint() - start) / 1e6));
    return {
      ok: false,
      domain: cleanDomain,
      dnsIp: dnsIp || 'System',
      addresses: [],
      latencyMs,
      error: err.code || err.message,
    };
  }
}

// ======================== PURE COMMAND BUILDERS ========================
// Windows/macOS builders return shell/PowerShell command strings.
// Linux builders return argv arrays (no shell involved).

export function buildWindowsApplyCommands({
  adapters, primary, secondary, ipv6Primary, ipv6Secondary, ipv6Mode = 'apply', autoFlush = true,
} = {}) {
  const mode = normalizeIpv6Mode(ipv6Mode);
  const v4 = validList([primary, secondary], isValidIPv4);
  const v6 = validList([ipv6Primary, ipv6Secondary], isValidIPv6);
  if (v4.length === 0) throw new Error('No valid IPv4 DNS address provided');
  const lines = [];
  for (const adapter of adapterNames(adapters)) {
    const alias = adapter.replace(/'/g, "''");
    if (mode !== 'disable') {
      lines.push(`Enable-NetAdapterBinding -Name '${alias}' -ComponentID ms_tcpip6 -ErrorAction SilentlyContinue`);
    }
    lines.push(
      `Set-DnsClientServerAddress -InterfaceAlias '${alias}' -ServerAddresses @(${v4.map((ip) => `'${ip}'`).join(',')})`
    );
    if (mode === 'apply' && v6.length > 0) {
      lines.push(
        `Set-DnsClientServerAddress -InterfaceAlias '${alias}' -ServerAddresses @(${v6.map((ip) => `'${ip}'`).join(',')})`
      );
    } else if (mode === 'disable') {
      lines.push(`Disable-NetAdapterBinding -Name '${alias}' -ComponentID ms_tcpip6 -ErrorAction SilentlyContinue`);
    } else {
      // ipv4-only (or apply with no IPv6 servers): clear static IPv6 DNS -> DHCP
      lines.push(`netsh interface ipv6 set dnsservers name="${adapter}" source=dhcp`);
    }
  }
  if (autoFlush) lines.push('ipconfig /flushdns | Out-Null');
  return lines;
}

export function buildWindowsResetCommands({ adapters, autoFlush = true } = {}) {
  const lines = [];
  for (const adapter of adapterNames(adapters)) {
    const alias = adapter.replace(/'/g, "''");
    lines.push(`Enable-NetAdapterBinding -Name '${alias}' -ComponentID ms_tcpip6 -ErrorAction SilentlyContinue`);
    lines.push(`Set-DnsClientServerAddress -InterfaceAlias '${alias}' -ResetServerAddresses`);
    lines.push(`netsh interface ipv6 set dnsservers name="${adapter}" source=dhcp`);
  }
  if (autoFlush) lines.push('ipconfig /flushdns | Out-Null');
  return lines;
}

function macQuote(name) {
  return `'${name.replace(/'/g, `'\\''`)}'`;
}

export function buildMacApplyCommands({
  adapters, primary, secondary, ipv6Primary, ipv6Secondary, ipv6Mode = 'apply', autoFlush = true,
} = {}) {
  const mode = normalizeIpv6Mode(ipv6Mode);
  const v4 = validList([primary, secondary], isValidIPv4);
  const v6 = validList([ipv6Primary, ipv6Secondary], isValidIPv6);
  if (v4.length === 0) throw new Error('No valid IPv4 DNS address provided');
  // -setdnsservers replaces the whole list, so v4-only naturally clears v6 DNS.
  const dnsList = mode === 'apply' ? [...v4, ...v6] : v4;
  const cmds = [];
  for (const adapter of adapterNames(adapters)) {
    const quoted = macQuote(adapter);
    if (mode !== 'disable') {
      cmds.push(`networksetup -setv6automatic ${quoted} || true`);
    }
    cmds.push(`networksetup -setdnsservers ${quoted} ${dnsList.join(' ')}`);
    if (mode === 'disable') {
      cmds.push(`networksetup -setv6off ${quoted} || true`);
    }
  }
  if (autoFlush) cmds.push('dscacheutil -flushcache; killall -HUP mDNSResponder || true');
  return cmds;
}

export function buildMacResetCommands({ adapters, autoFlush = true } = {}) {
  const cmds = [];
  for (const adapter of adapterNames(adapters)) {
    const quoted = macQuote(adapter);
    cmds.push(`networksetup -setdnsservers ${quoted} Empty`);
    cmds.push(`networksetup -setv6automatic ${quoted} || true`);
  }
  if (autoFlush) cmds.push('dscacheutil -flushcache; killall -HUP mDNSResponder || true');
  return cmds;
}

/**
 * Linux apply commands as argv arrays.
 * backend 'nmcli': adapters are NetworkManager connection names.
 * backend 'resolvectl': adapters are device/interface names.
 */
export function buildLinuxApplyCommands({
  adapters, primary, secondary, ipv6Primary, ipv6Secondary,
  ipv6Mode = 'apply', autoFlush = true, backend = 'nmcli',
} = {}) {
  const mode = normalizeIpv6Mode(ipv6Mode);
  const v4 = validList([primary, secondary], isValidIPv4);
  const v6 = validList([ipv6Primary, ipv6Secondary], isValidIPv6);
  if (v4.length === 0) throw new Error('No valid IPv4 DNS address provided');
  const names = adapterNames(adapters);
  const cmds = [];

  if (backend === 'resolvectl') {
    if (mode === 'disable') {
      throw new Error(
        'Disabling IPv6 needs NetworkManager (nmcli); systemd-resolved (resolvectl) cannot disable IPv6 on a link.'
      );
    }
    const ips = mode === 'apply' ? [...v4, ...v6] : v4;
    for (const dev of names) {
      cmds.push(['resolvectl', 'dns', dev, ...ips]);
      cmds.push(['resolvectl', 'default-route', dev, 'true']);
    }
  } else if (backend === 'nmcli') {
    for (const conn of names) {
      const modify = [
        'nmcli', 'connection', 'modify', conn,
        'ipv4.dns', v4.join(' '),
        'ipv4.ignore-auto-dns', 'yes',
      ];
      if (mode === 'apply' && v6.length > 0) {
        modify.push('ipv6.method', 'auto', 'ipv6.dns', v6.join(' '), 'ipv6.ignore-auto-dns', 'yes');
      } else if (mode === 'disable') {
        modify.push('ipv6.method', 'ignore', 'ipv6.dns', '', 'ipv6.ignore-auto-dns', 'yes');
      } else {
        // ipv4-only (or apply with no IPv6 servers): clear static IPv6 DNS,
        // keep IPv6 enabled but do not take DNS from RA/DHCPv6.
        modify.push('ipv6.method', 'auto', 'ipv6.dns', '', 'ipv6.ignore-auto-dns', 'yes');
      }
      cmds.push(modify);
      cmds.push(['nmcli', 'connection', 'up', conn]);
    }
  } else {
    throw new Error(`Unknown Linux DNS backend: ${backend}`);
  }

  if (autoFlush) cmds.push(['resolvectl', 'flush-caches']);
  return cmds;
}

export function buildLinuxResetCommands({ adapters, autoFlush = true, backend = 'nmcli' } = {}) {
  const names = adapterNames(adapters);
  const cmds = [];
  if (backend === 'resolvectl') {
    for (const dev of names) {
      cmds.push(['resolvectl', 'revert', dev]);
    }
  } else if (backend === 'nmcli') {
    for (const conn of names) {
      cmds.push([
        'nmcli', 'connection', 'modify', conn,
        'ipv4.dns', '',
        'ipv4.ignore-auto-dns', 'no',
        'ipv6.dns', '',
        'ipv6.ignore-auto-dns', 'no',
        'ipv6.method', 'auto',
      ]);
      cmds.push(['nmcli', 'connection', 'up', conn]);
    }
  } else {
    throw new Error(`Unknown Linux DNS backend: ${backend}`);
  }
  if (autoFlush) cmds.push(['resolvectl', 'flush-caches']);
  return cmds;
}

function formatArgv(argv) {
  return argv.map((a) => (a === '' ? "''" : /[\s']/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(' ');
}

function formatCommands(commands) {
  return commands.map((c) => (Array.isArray(c) ? formatArgv(c) : c));
}

// ======================== WINDOWS ENGINE ========================
async function isWindowsAdmin() {
  try {
    await execAsync('net session', { windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function runWindowsPowerShell(script, elevatePromptMode = 'on-demand') {
  const mode = normalizeElevatePromptMode(elevatePromptMode);
  const tmpFile = path.join(os.tmpdir(), `dns-changer-pro-${Date.now()}-${Math.random().toString(16).slice(2)}.ps1`);
  fs.writeFileSync(tmpFile, `$ErrorActionPreference = 'Stop'\n${script}`, 'utf8');
  const runDirect = () =>
    execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpFile], {
      windowsHide: true,
      timeout: 25000,
    });
  const runElevated = () => {
    const escapedTmp = tmpFile.replace(/'/g, "''");
    const launcher = `$p = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','${escapedTmp}' -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode`;
    return execFileAsync('powershell.exe', ['-NoProfile', '-Command', launcher], {
      windowsHide: true,
      timeout: 60000,
    });
  };
  try {
    if (await isWindowsAdmin()) return await runDirect();
    if (mode === 'always') return await runElevated();
    try {
      return await runDirect();
    } catch {
      return await runElevated(); // on-demand: elevate only after direct failure
    }
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

async function getWindowsAdapters() {
  const ps = `
    $defaultRoute = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1
    $adapters = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Virtual -eq $false -or $_.Status -eq 'Up' } | Select-Object Name, InterfaceDescription, InterfaceIndex, @{Name='StatusStr';Expression={$_.Status.ToString()}}, MacAddress, @{Name='MediaTypeStr';Expression={$_.MediaType.ToString()}}
    $ipv4 = Get-DnsClientServerAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object InterfaceAlias, ServerAddresses
    $ipv6 = Get-DnsClientServerAddress -AddressFamily IPv6 -ErrorAction SilentlyContinue | Select-Object InterfaceAlias, ServerAddresses
    $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object InterfaceAlias, IPAddress, PrefixOrigin
    [PSCustomObject]@{
      defaultIfIndex = if ($defaultRoute) { $defaultRoute.InterfaceIndex } else { $null }
      adapters = @($adapters)
      ipv4 = @($ipv4)
      ipv6 = @($ipv6)
      ips = @($ips)
    } | ConvertTo-Json -Depth 4
  `;
  const tmpFile = path.join(os.tmpdir(), `dns-changer-pro-list-${Date.now()}.ps1`);
  fs.writeFileSync(tmpFile, ps, 'utf8');
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpFile],
      { windowsHide: true, timeout: 25000 }
    ));
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
  const parsed = JSON.parse(stdout || '{}');
  const adapters = Array.isArray(parsed.adapters) ? parsed.adapters : parsed.adapters ? [parsed.adapters] : [];
  const ipv4List = Array.isArray(parsed.ipv4) ? parsed.ipv4 : [];
  const ipv6List = Array.isArray(parsed.ipv6) ? parsed.ipv6 : [];
  const ipList = Array.isArray(parsed.ips) ? parsed.ips : [];
  const defaultIfIndex = parsed.defaultIfIndex;

  const mapped = adapters.map((a) => {
    const d4 = ipv4List.find((x) => x.InterfaceAlias === a.Name);
    const d6 = ipv6List.find((x) => x.InterfaceAlias === a.Name);
    const ipObj = ipList.find((x) => x.InterfaceAlias === a.Name && !String(x.IPAddress).startsWith('169.254'));
    const toArr = (v) => (Array.isArray(v) ? v.map(String) : v ? [String(v)] : []);
    const rawStatus = String(a.StatusStr ?? a.Status ?? '').toLowerCase();
    const isConnected = rawStatus === 'up' || rawStatus === 'connected' || rawStatus === '2';
    const isWifi = /wi-?fi|wireless|802\.11|wlan|native80211/i.test(
      `${a.Name} ${a.InterfaceDescription} ${a.MediaTypeStr || a.MediaType || ''}`
    );
    const dns4 = toArr(d4?.ServerAddresses).filter(isValidIPv4);
    return {
      name: a.Name,
      description: a.InterfaceDescription || a.Name,
      type: isWifi ? 'Wi-Fi' : 'Ethernet',
      status: isConnected ? 'Connected' : 'Disconnected',
      ipAddress: ipObj?.IPAddress || '—',
      macAddress: a.MacAddress || '—',
      dnsServers: dns4,
      ipv6DnsServers: toArr(d6?.ServerAddresses).filter(isValidIPv6),
      isDhcp: dns4.length === 0,
      isPrimary: defaultIfIndex != null ? a.InterfaceIndex === defaultIfIndex : false,
    };
  });

  mapped.sort((a, b) => Number(b.status === 'Connected') - Number(a.status === 'Connected'));
  if (!mapped.some((a) => a.isPrimary)) {
    const firstConn = mapped.find((a) => a.status === 'Connected');
    if (firstConn) firstConn.isPrimary = true;
  }
  return mapped;
}

// ======================== macOS ENGINE ========================
async function runMacPrivilegedShell(shellCommand, elevatePromptMode = 'on-demand') {
  const mode = normalizeElevatePromptMode(elevatePromptMode);
  const runElevated = () => {
    const escaped = shellCommand.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return execFileAsync(
      'osascript',
      ['-e', `do shell script "${escaped}" with administrator privileges`],
      { timeout: 60000 }
    );
  };
  if (mode === 'always' && !(typeof process.getuid === 'function' && process.getuid() === 0)) {
    return runElevated();
  }
  try {
    return await execAsync(shellCommand, { timeout: 20000 });
  } catch (err) {
    if (typeof process.getuid === 'function' && process.getuid() === 0) throw err;
    return runElevated();
  }
}

async function getMacAdapters() {
  const { stdout: servicesOut } = await execFileAsync('networksetup', ['-listallnetworkservices'], { timeout: 10000 });
  const services = servicesOut
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('An asterisk') && !l.startsWith('*'));

  const result = [];
  for (const name of services) {
    try {
      const [{ stdout: infoOut }, { stdout: dnsOut }] = await Promise.all([
        execFileAsync('networksetup', ['-getinfo', name]),
        execFileAsync('networksetup', ['-getdnsservers', name]),
      ]);
      const ipMatch = infoOut.match(/^IP address:\s*(.+)$/m);
      const ip = ipMatch ? ipMatch[1].trim() : '—';
      const isConnected = ip !== '—' && ip !== 'none' && isValidIp(ip);
      const dnsLines = dnsOut.split(/\r?\n/).map((l) => l.trim()).filter(isValidIp);
      result.push({
        name,
        description: `macOS ${name} Service`,
        type: /wi-?fi|airport/i.test(name) ? 'Wi-Fi' : 'Ethernet',
        status: isConnected ? 'Connected' : 'Disconnected',
        ipAddress: isConnected ? ip : '—',
        macAddress: '—',
        dnsServers: dnsLines.filter(isValidIPv4),
        ipv6DnsServers: dnsLines.filter(isValidIPv6),
        isDhcp: dnsLines.length === 0,
        isPrimary: isConnected && result.filter((r) => r.status === 'Connected').length === 0,
      });
    } catch {
      // Skip unreadable service
    }
  }
  return result;
}

// ======================== LINUX ENGINE ========================
function commandExists(cmd) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  return dirs.some((dir) => {
    try {
      fs.accessSync(path.join(dir, cmd), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Picks the Linux DNS backend: NetworkManager (nmcli) preferred, then
 * systemd-resolved (resolvectl). Returns null when neither is usable.
 */
export async function detectLinuxBackend() {
  if (commandExists('nmcli')) {
    try {
      // Verify NetworkManager is actually running, not just installed.
      await execFileAsync('nmcli', ['-t', '-f', 'STATE', 'general'], { timeout: 5000 });
      return 'nmcli';
    } catch {
      // fall through to resolvectl
    }
  }
  if (commandExists('resolvectl')) return 'resolvectl';
  return null;
}

function parseResolvConf() {
  const v4 = [];
  const v6 = [];
  try {
    const raw = fs.readFileSync('/etc/resolv.conf', 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = line.trim().match(/^nameserver\s+(\S+)/);
      if (!m) continue;
      if (isValidIPv4(m[1])) v4.push(m[1]);
      else if (isValidIPv6(m[1])) v6.push(m[1]);
    }
  } catch {}
  return { v4, v6 };
}

async function linuxDefaultRouteDevice() {
  try {
    const { stdout } = await execFileAsync('ip', ['route', 'show', 'default'], { timeout: 5000 });
    let best = null;
    for (const line of stdout.split(/\r?\n/)) {
      const dev = line.match(/\bdev\s+(\S+)/)?.[1];
      if (!dev) continue;
      const metric = Number(line.match(/\bmetric\s+(\d+)/)?.[1] ?? 0);
      if (!best || metric < best.metric) best = { dev, metric };
    }
    return best?.dev || null;
  } catch {
    return null;
  }
}

function splitNmcliTerse(line) {
  // nmcli -t escapes ':' and '\' with a backslash inside fields.
  const fields = [];
  let current = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      current += line[i + 1];
      i++;
    } else if (ch === ':') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

async function linuxNmcliActiveConnections() {
  // Returns Map device -> { connection, type }
  const map = new Map();
  if (!commandExists('nmcli')) return map;
  try {
    const { stdout } = await execFileAsync(
      'nmcli',
      ['-t', '-f', 'NAME,DEVICE,TYPE,STATE', 'connection', 'show', '--active'],
      { timeout: 8000 }
    );
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
      const [name, device, type] = splitNmcliTerse(line);
      if (name && device && device !== '--') map.set(device, { connection: name, type: type || '' });
    }
  } catch {}
  return map;
}

async function linuxNmcliDeviceDns(device) {
  try {
    const { stdout } = await execFileAsync('nmcli', ['device', 'show', device], { timeout: 8000 });
    const v4 = [];
    const v6 = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m4 = line.match(/^IP4\.DNS\[\d+\]:\s*(\S+)/);
      const m6 = line.match(/^IP6\.DNS\[\d+\]:\s*(\S+)/);
      if (m4 && isValidIPv4(m4[1])) v4.push(m4[1]);
      if (m6 && isValidIPv6(m6[1])) v6.push(m6[1]);
    }
    return { v4, v6 };
  } catch {
    return null;
  }
}

async function linuxNmcliIgnoreAutoDns(connection) {
  try {
    const { stdout } = await execFileAsync(
      'nmcli',
      ['-g', 'ipv4.ignore-auto-dns', 'connection', 'show', connection],
      { timeout: 8000 }
    );
    return stdout.trim().toLowerCase() === 'yes';
  } catch {
    return null;
  }
}

async function getLinuxAdapters() {
  const interfaces = os.networkInterfaces();
  const [defaultDev, nmActive] = await Promise.all([
    linuxDefaultRouteDevice(),
    linuxNmcliActiveConnections(),
  ]);
  const resolv = parseResolvConf();
  const backend = await detectLinuxBackend();

  const adapters = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs || addrs.length === 0) continue;
    if (addrs.every((a) => a.internal)) continue; // loopback
    const ipv4 = addrs.find((a) => a.family === 'IPv4' && !a.internal);
    const nm = nmActive.get(name);
    const isPrimary = name === defaultDev;
    const connected = Boolean(ipv4) || isPrimary || Boolean(nm);

    let dnsServers = [];
    let ipv6DnsServers = [];
    let isDhcp = true;
    if (nm) {
      const devDns = await linuxNmcliDeviceDns(name);
      if (devDns) {
        dnsServers = devDns.v4;
        ipv6DnsServers = devDns.v6;
      }
      const ignoreAuto = await linuxNmcliIgnoreAutoDns(nm.connection);
      if (ignoreAuto != null) isDhcp = !ignoreAuto;
    }
    if (dnsServers.length === 0 && ipv6DnsServers.length === 0 && (isPrimary || !backend)) {
      dnsServers = resolv.v4;
      ipv6DnsServers = resolv.v6;
    }

    adapters.push({
      name,
      description: nm ? `NetworkManager connection "${nm.connection}"` : `${name} Network Interface`,
      type: /^(wl|wlan)/i.test(name) || /wifi|wireless/i.test(nm?.type || '') ? 'Wi-Fi' : 'Ethernet',
      status: connected ? 'Connected' : 'Disconnected',
      ipAddress: ipv4?.address || '—',
      macAddress: addrs.find((a) => a.mac && a.mac !== '00:00:00:00:00:00')?.mac || '—',
      dnsServers,
      ipv6DnsServers,
      isDhcp,
      isPrimary,
      device: name,
      connectionName: nm?.connection || null,
    });
  }

  adapters.sort(
    (a, b) =>
      Number(b.isPrimary) - Number(a.isPrimary) ||
      Number(b.status === 'Connected') - Number(a.status === 'Connected')
  );
  if (adapters.length > 0 && !adapters.some((a) => a.isPrimary)) {
    const firstConnected = adapters.find((a) => a.status === 'Connected') || adapters[0];
    firstConnected.isPrimary = true;
  }
  return adapters;
}

function shellEscapeArg(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

async function runLinuxCommands(argvCommands, elevatePromptMode = 'on-demand') {
  const mode = normalizeElevatePromptMode(elevatePromptMode);
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const isFlush = (argv) => argv[0] === 'resolvectl' && argv[1] === 'flush-caches';

  const runDirect = async () => {
    for (const argv of argvCommands) {
      try {
        await execFileAsync(argv[0], argv.slice(1), { timeout: 30000 });
      } catch (err) {
        if (isFlush(argv)) continue; // cache flush is best-effort
        const detail = (err.stderr || err.stdout || err.message || '').toString().trim();
        throw new Error(`Command failed: ${formatArgv(argv)}${detail ? ` — ${detail}` : ''}`);
      }
    }
  };

  const runElevated = async () => {
    if (!commandExists('pkexec')) {
      throw new Error(
        'Administrator privileges are required but pkexec (polkit) is not available. ' +
          'Install polkit or run DNS Changer Pro as root.'
      );
    }
    const essential = argvCommands.filter((argv) => !isFlush(argv));
    const flush = argvCommands.filter(isFlush);
    if (essential.length > 0) {
      const script = essential.map((argv) => argv.map(shellEscapeArg).join(' ')).join(' && ');
      try {
        await execFileAsync('pkexec', ['/bin/sh', '-c', script], { timeout: 90000 });
      } catch (err) {
        const detail = (err.stderr || err.stdout || err.message || '').toString().trim();
        throw new Error(`Elevated command failed${detail ? ` — ${detail}` : ''}`);
      }
    }
    for (const argv of flush) {
      try {
        await execFileAsync(argv[0], argv.slice(1), { timeout: 15000 });
      } catch {
        try {
          await execFileAsync('pkexec', argv, { timeout: 60000 });
        } catch {}
      }
    }
  };

  if (isRoot) return runDirect();
  if (mode === 'always') return runElevated();
  try {
    return await runDirect();
  } catch (err) {
    if (!commandExists('pkexec')) throw err;
    return runElevated(); // on-demand: elevate only after direct failure
  }
}

/**
 * Maps requested adapter names to backend targets. For nmcli the target is
 * the connection name (looked up from the device when needed); for
 * resolvectl it is the device name.
 */
async function linuxTargets(requestedNames, backend) {
  if (backend === 'resolvectl') return requestedNames;
  const adapters = await getLinuxAdapters();
  return requestedNames.map((name) => {
    const match = adapters.find((a) => a.name === name || a.device === name || a.connectionName === name);
    return match?.connectionName || name; // assume it already is a connection name
  });
}

// ======================== PUBLIC UNIFIED API ========================
const SUPPORTED_PLATFORMS = ['win32', 'darwin', 'linux'];

function assertSupportedPlatform() {
  if (!SUPPORTED_PLATFORMS.includes(process.platform)) {
    throw new Error(
      `Unsupported platform: ${process.platform}. DNS Changer Pro supports Windows, macOS and Linux.`
    );
  }
}

export async function getSystemPlatformInfo() {
  const platform = process.platform;
  const osLabel =
    platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform === 'linux' ? 'Linux' : platform;
  const supported = SUPPORTED_PLATFORMS.includes(platform);
  let isAdmin = false;
  if (platform === 'win32') {
    isAdmin = await isWindowsAdmin();
  } else if (platform === 'darwin' || platform === 'linux') {
    isAdmin = typeof process.getuid === 'function' ? process.getuid() === 0 : false;
  }
  const backend = platform === 'linux' ? await detectLinuxBackend() : null;
  return {
    platform,
    arch: process.arch,
    osLabel,
    hostname: os.hostname(),
    release: os.release(),
    isNativeSupported: supported && (platform !== 'linux' || Boolean(backend) || isDryRun()),
    isAdmin,
    backend,
    dryRun: isDryRun(),
    mode: isDryRun() ? 'dry-run' : supported ? 'native' : 'unsupported',
  };
}

export async function listNetworkAdapters() {
  assertSupportedPlatform();
  let adapters;
  if (process.platform === 'win32') adapters = await getWindowsAdapters();
  else if (process.platform === 'darwin') adapters = await getMacAdapters();
  else adapters = await getLinuxAdapters();
  return {
    ok: true,
    mode: isDryRun() ? 'dry-run' : 'native',
    ...(process.platform === 'linux' ? { backend: await detectLinuxBackend() } : {}),
    adapters,
  };
}

async function resolveTargetAdapters(adapters) {
  const requested = adapterNames(adapters);
  if (requested.length > 0) return requested;
  const detected = await listNetworkAdapters();
  const targets = resolveAdapterScope({ adapterScope: 'connected' }, detected.adapters);
  if (targets.length === 0) {
    throw new Error('No network adapters found to apply DNS settings to.');
  }
  return targets;
}

function validateApplyInputs({ primary, secondary, ipv6Primary, ipv6Secondary }) {
  if (!isValidIPv4(primary)) throw new Error(`Invalid Primary IPv4 address: ${primary}`);
  if (secondary && !isValidIPv4(secondary)) {
    throw new Error(`Invalid Secondary IPv4 address: ${secondary}`);
  }
  if (ipv6Primary && !isValidIPv6(ipv6Primary)) {
    throw new Error(`Invalid Primary IPv6 address: ${ipv6Primary}`);
  }
  if (ipv6Secondary && !isValidIPv6(ipv6Secondary)) {
    throw new Error(`Invalid Secondary IPv6 address: ${ipv6Secondary}`);
  }
  return {
    primary: primary.trim(),
    secondary: secondary ? secondary.trim() : '',
    ipv6Primary: ipv6Primary ? ipv6Primary.trim() : '',
    ipv6Secondary: ipv6Secondary ? ipv6Secondary.trim() : '',
  };
}

export async function applyDnsConfiguration({
  id,
  name,
  primary,
  secondary,
  ipv6Primary,
  ipv6Secondary,
  adapters,
  ipv6Mode = 'apply',
  autoFlush = true,
  elevatePromptMode = 'on-demand',
} = {}) {
  assertSupportedPlatform();
  const ips = validateApplyInputs({ primary, secondary, ipv6Primary, ipv6Secondary });
  const mode = normalizeIpv6Mode(ipv6Mode);
  const targetAdapters = await resolveTargetAdapters(adapters);
  const args = { adapters: targetAdapters, ...ips, ipv6Mode: mode, autoFlush };

  if (process.platform === 'linux') {
    const backend = (await detectLinuxBackend()) || (isDryRun() ? 'nmcli' : null);
    if (!backend) {
      throw new Error(
        'No supported Linux DNS backend found. Install NetworkManager (nmcli) or systemd-resolved (resolvectl).'
      );
    }
    const targets = isDryRun() ? targetAdapters : await linuxTargets(targetAdapters, backend);
    const commands = buildLinuxApplyCommands({ ...args, adapters: targets, backend });
    if (isDryRun()) {
      return {
        ok: true, mode: 'dry-run', backend, ipv6Mode: mode,
        appliedTo: targetAdapters,
        commandsExecuted: formatCommands(commands).map((c) => `[dry-run] ${c}`),
      };
    }
    await runLinuxCommands(commands, elevatePromptMode);
    return {
      ok: true, mode: 'native', backend, ipv6Mode: mode,
      appliedTo: targetAdapters, commandsExecuted: formatCommands(commands),
    };
  }

  const commands =
    process.platform === 'win32' ? buildWindowsApplyCommands(args) : buildMacApplyCommands(args);
  if (isDryRun()) {
    return {
      ok: true, mode: 'dry-run', ipv6Mode: mode,
      appliedTo: targetAdapters,
      commandsExecuted: commands.map((c) => `[dry-run] ${c}`),
    };
  }
  if (process.platform === 'win32') {
    await runWindowsPowerShell(commands.join('\n'), elevatePromptMode);
  } else {
    await runMacPrivilegedShell(commands.join(' && '), elevatePromptMode);
  }
  return { ok: true, mode: 'native', ipv6Mode: mode, appliedTo: targetAdapters, commandsExecuted: commands };
}

export async function resetDnsToDhcp({ adapters, autoFlush = true, elevatePromptMode = 'on-demand' } = {}) {
  assertSupportedPlatform();
  const targetAdapters = await resolveTargetAdapters(adapters);

  if (process.platform === 'linux') {
    const backend = (await detectLinuxBackend()) || (isDryRun() ? 'nmcli' : null);
    if (!backend) {
      throw new Error(
        'No supported Linux DNS backend found. Install NetworkManager (nmcli) or systemd-resolved (resolvectl).'
      );
    }
    const targets = isDryRun() ? targetAdapters : await linuxTargets(targetAdapters, backend);
    const commands = buildLinuxResetCommands({ adapters: targets, autoFlush, backend });
    if (isDryRun()) {
      return {
        ok: true, mode: 'dry-run', backend,
        resetAdapters: targetAdapters,
        commandsExecuted: formatCommands(commands).map((c) => `[dry-run] ${c}`),
      };
    }
    await runLinuxCommands(commands, elevatePromptMode);
    return {
      ok: true, mode: 'native', backend,
      resetAdapters: targetAdapters, commandsExecuted: formatCommands(commands),
    };
  }

  const commands =
    process.platform === 'win32'
      ? buildWindowsResetCommands({ adapters: targetAdapters, autoFlush })
      : buildMacResetCommands({ adapters: targetAdapters, autoFlush });
  if (isDryRun()) {
    return {
      ok: true, mode: 'dry-run',
      resetAdapters: targetAdapters,
      commandsExecuted: commands.map((c) => `[dry-run] ${c}`),
    };
  }
  if (process.platform === 'win32') {
    await runWindowsPowerShell(commands.join('\n'), elevatePromptMode);
  } else {
    await runMacPrivilegedShell(commands.join(' && '), elevatePromptMode);
  }
  return { ok: true, mode: 'native', resetAdapters: targetAdapters, commandsExecuted: commands };
}

export async function flushOsDnsCache({ elevatePromptMode = 'on-demand' } = {}) {
  assertSupportedPlatform();
  if (isDryRun()) {
    const cmd =
      process.platform === 'win32'
        ? 'ipconfig /flushdns'
        : process.platform === 'darwin'
          ? 'dscacheutil -flushcache; killall -HUP mDNSResponder'
          : 'resolvectl flush-caches';
    return { ok: true, mode: 'dry-run', output: `[dry-run] ${cmd}`, commandsExecuted: [`[dry-run] ${cmd}`] };
  }
  if (process.platform === 'win32') {
    const { stdout } = await execAsync('ipconfig /flushdns', { windowsHide: true });
    return { ok: true, mode: 'native', output: stdout.trim() || 'Windows DNS Resolver Cache flushed.' };
  }
  if (process.platform === 'darwin') {
    await runMacPrivilegedShell(
      'dscacheutil -flushcache; killall -HUP mDNSResponder || true',
      elevatePromptMode
    );
    return { ok: true, mode: 'native', output: 'macOS DNS cache (mDNSResponder) flushed.' };
  }
  // Linux
  if (commandExists('resolvectl')) {
    await runLinuxCommands([['resolvectl', 'flush-caches']], elevatePromptMode);
    return { ok: true, mode: 'native', backend: 'resolvectl', output: 'systemd-resolved DNS cache flushed.' };
  }
  if (commandExists('systemd-resolve')) {
    await runLinuxCommands([['systemd-resolve', '--flush-caches']], elevatePromptMode);
    return { ok: true, mode: 'native', backend: 'systemd-resolve', output: 'systemd-resolved DNS cache flushed.' };
  }
  throw new Error(
    'No DNS cache flush tool found on this Linux system (needs resolvectl from systemd-resolved).'
  );
}
