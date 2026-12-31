# Warframe Tile Scanner

3D procedural mission layout viewer for Warframe. Drop your `EE.log` (or paste a `.lp` path) in your browser to inspect the map, customize room callouts/colors, and view Void Cascade Exolizer spawns.

**Live:** https://johnwf01.github.io/warframe-tile-scanner/

## Usage

**Web:** Open the link above, press `Win + R` → `%LOCALAPPDATA%\Warframe`, and drag `EE.log` onto the page. Everything stays local in your browser.

**Live Mode (auto-update):** Download [`watcher.py`](./watcher.py) (requires Python 3.8+, no extra packages) and open it with Python (Right-click → **Open with** → **Python**, or `python watcher.py`). It watches `EE.log` locally over a token-authenticated `127.0.0.1` bridge (no raw logs or PII ever leave your PC) and opens the scanner automatically. First time: click **Allow** if your browser asks for local network access.

**Local:**
```bash
python -m http.server 8080
```
Then open `http://127.0.0.1:8080/`.

## Feedback

Found a bug or have feedback? Contact `memati212121` on Discord.

## License

MIT. Unaffiliated with Digital Extremes Ltd.
