# DNS Changer Pro

Fast, honest DNS switching for **Windows, macOS and Linux**. Pick a resolver, see its real speed, apply it to your adapters in one click — and every setting does what it says.

![DNS Changer Pro](docs/screenshots/hero.png)

## Features

- **57 DNS presets** across 6 world regions with real country flags — search, filter by purpose, grid or list view, favorites, full details (IPv4/IPv6, DoH/DoT, DNSSEC, no-logs)
- **Real speed benchmark** — actual UDP/53 DNS queries, 3 samples per server, median latency + jitter, replies validated (no fake "online")
- **Custom DNS profiles** — your own IPv4/IPv6 resolvers, saved and one-click applied
- **Real OS switching**
  - Windows: PowerShell `Set-DnsClientServerAddress` + cache flush, UAC when needed
  - macOS: `networksetup` + cache flush, admin prompt when needed
  - Linux: NetworkManager (`nmcli`) or systemd-resolved (`resolvectl`), polkit prompt when needed — if neither exists the app says so instead of pretending
- **IPv6 your way** — apply provider IPv6, IPv4-only (clears IPv6 DNS), or disable IPv6 for leak protection
- **Settings that work** — adapter scope (all connected / primary / selected), auto-connect last DNS on launch, auto-failover to the fastest fallback if your DNS stops answering, restore DHCP on quit, confirm before reset, launch on login, tray, themes (Dark / Midnight / Light), backup export/import
- **In-app updates** — checks GitHub Releases and downloads the right installer for your platform and CPU
- Right-click menus, keyboard shortcut `Ctrl/Cmd + ,` for settings, activity log

![DNS Servers](docs/screenshots/servers.png)
![Speed Test](docs/screenshots/benchmark.png)
![Settings](docs/screenshots/settings.png)

## Downloads

Grab the latest from [Releases](../../releases):

| Platform | Files |
| --- | --- |
| Windows | `DNS-Changer-Pro-Setup-2.2.0-x64.exe` / `-arm64.exe` (installer) · `DNS-Changer-Pro-Portable-2.2.0-x64.exe` / `-arm64.exe` (portable) |
| macOS | `DNS-Changer-Pro-2.2.0-arm64.dmg` / `-x64.dmg` (+ `.zip`) |
| Linux | `DNS-Changer-Pro-2.2.0-x86_64.AppImage` / `-amd64.deb` (+ arm64) |

Linux needs NetworkManager or systemd-resolved for DNS changes (standard on Ubuntu/Fedora/etc.).

## Develop

```bash
npm ci
npm run dev        # Vite + Electron
npm test           # unit tests (dry-run: never touches your DNS)
npx tsc --noEmit
npm run build
npm run smoke      # headless Electron smoke test
npm run build:win  # or build:mac / build:linux / build:all
```

## License

MIT
