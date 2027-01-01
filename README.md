# Warframe Tile Scanner

3D procedural mission layout viewer for Warframe. Drop your `EE.log` (or paste a `.lp` path) in your browser to inspect the map, customize room callouts/colors, and view Void Cascade Exolizer spawns.

**Live:** https://johnwf01.github.io/warframe-tile-scanner/

## Usage

**Web:** Open the link above, press `Win + R` → `%LOCALAPPDATA%\Warframe`, and drag `EE.log` onto the page. Everything stays local in your browser.

**Live Mode (auto-update):** Download [`watcher.pyw`](./watcher.pyw) (requires Python 3.8+, no extra packages) and double-click it (on Linux/macOS: `python3 watcher.pyw`). On Windows it runs silently in your system tray (right-click the tray icon to open the scanner or quit), watches `EE.log` locally over a token-authenticated `127.0.0.1` bridge (no raw logs or PII ever leave your PC), and opens the scanner automatically. First time: click **Allow** if your browser asks for local network access.

**Safety:** Strictly read-only — only parses `EE.log` locally. Never reads or modifies game memory, touches game files, injects into Warframe, or sends inputs.

## Feedback

Found a bug or have feedback? Contact `memati212121` on Discord.

## License

MIT. Unaffiliated with Digital Extremes Ltd.
