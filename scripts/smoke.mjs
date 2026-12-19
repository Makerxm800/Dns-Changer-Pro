#!/usr/bin/env node
/**
 * Headless smoke test: launches the real Electron app with DNS dry-run on
 * and a throwaway userData dir, waits for the window to load, and asserts
 * the rendered page contains "DNS Changer Pro" with no console errors.
 * The main process does the in-app checks when DNS_CHANGER_PRO_SMOKE=1
 * (see runSmokeChecks in electron/main.js) and prints a SMOKE_RESULT line.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Ensure a production build exists for the app to load.
if (!fs.existsSync(path.join(repoRoot, 'dist', 'index.html'))) {
  console.log('[smoke] dist/ missing, running vite build...');
  const build = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (build.status !== 0) {
    console.error('[smoke] vite build failed');
    process.exit(1);
  }
}

const electronBin = path.join(
  repoRoot,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'electron.cmd' : 'electron'
);
if (!fs.existsSync(electronBin)) {
  console.error('[smoke] electron binary not found; run npm ci first');
  process.exit(1);
}

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dns-changer-pro-smoke-'));
const env = {
  ...process.env,
  DNS_CHANGER_PRO_DRY_RUN: '1', // never touch real DNS
  DNS_CHANGER_PRO_SMOKE: '1',
  DNS_CHANGER_PRO_USER_DATA: userDataDir,
};

let command = electronBin;
let args = ['.', '--no-sandbox', '--disable-gpu'];
// Headless Linux without a display: run under a virtual framebuffer.
if (process.platform === 'linux' && !process.env.DISPLAY) {
  const xvfb = spawnSync('which', ['xvfb-run'], { encoding: 'utf8' });
  if (xvfb.status === 0 && xvfb.stdout.trim()) {
    command = xvfb.stdout.trim();
    args = ['-a', electronBin, ...args];
  }
}

console.log(`[smoke] launching: ${command} ${args.join(' ')}`);
const child = spawn(command, args, { cwd: repoRoot, env });

let output = '';
child.stdout.on('data', (d) => {
  output += d;
  process.stdout.write(d);
});
child.stderr.on('data', (d) => {
  output += d;
  process.stderr.write(d);
});

const killer = setTimeout(() => {
  console.error('[smoke] timed out after 60s, killing Electron');
  child.kill('SIGKILL');
}, 60000);

child.on('error', (err) => {
  clearTimeout(killer);
  console.error(`[smoke] failed to launch Electron: ${err.message}`);
  cleanup();
  process.exit(1);
});

child.on('close', (code) => {
  clearTimeout(killer);
  cleanup();
  const match = output.match(/SMOKE_RESULT (\{.*\})/);
  if (!match) {
    console.error('[smoke] FAIL: no SMOKE_RESULT from main process');
    process.exit(1);
  }
  let result;
  try {
    result = JSON.parse(match[1]);
  } catch {
    console.error('[smoke] FAIL: unparseable SMOKE_RESULT');
    process.exit(1);
  }
  if (code !== 0 || !result.ok || (result.consoleErrors || []).length > 0) {
    console.error(`[smoke] FAIL: ${JSON.stringify(result)}`);
    process.exit(1);
  }
  console.log(`[smoke] PASS: title="${result.title}" consoleErrors=0`);
  process.exit(0);
});

function cleanup() {
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  } catch {}
}
