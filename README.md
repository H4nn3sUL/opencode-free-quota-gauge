# OpenCode Free Quota Gauge

[![Release](https://img.shields.io/github/v/release/H4nn3sUL/opencode-free-quota-gauge)](https://github.com/H4nn3sUL/opencode-free-quota-gauge/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A circular quota gauge for **OpenCode Desktop** that estimates how many **free-model requests** you have left today — the "remaining quota" ring that OpenCode itself does not provide for its hosted free tier.

The gauge sits in the composer toolbar, next to a live counter. A composer pill opens the full breakdown.

```
┌─────────────────────────────────────────────┐
│  ◔  302 übrig                               │  ← composer toolbar slot
└─────────────────────────────────────────────┘

Gratis: 302 übrig  ▾
  Heute verbraucht          279 Anfragen
  Tageslimit (gemessen)     581 Anfragen · 29.12.
  Verbleibend (geschätzt)   302 Anfragen
  Gemessene Limits          29.12. 581
  Reset                     01:00 Uhr (00:00 UTC) · in 13 h 30 min
  ↻ Jetzt aktualisieren
```

> **UI language:** the labels are currently German (the author's locale). The values and logic are locale-independent.

---

## Why is the number "estimated"?

OpenCode's hosted free tier has **no published fixed daily limit** and **no remaining-quota API or response header**. The limit is capacity-dependent, counted per IP address in a UTC-day bucket, and shared across the free models. Maintainers have confirmed this repeatedly (for example in [anomalyco/opencode#55816](https://github.com/anomalyco/opencode/issues/55816) and related issues), and the client/server source contains no counter to read.

What *is* observable locally:

1. Every **assistant model step** is one request to the model. A single chat message that calls tools produces several requests. All free models draw from the same bucket.
2. When a request is refused by the free limit, OpenCode stores a `provider.free-limit` error (`FreeUsageLimitError`, HTTP 429) on the message.
3. The request counter resets at **00:00 UTC** (01:00 CET in winter). The `Retry-After` value is jittered and is not the real reset time.
4. On a day that ends in a refusal, the number of accepted requests up to that point is a **direct, empirical measurement of that day's daily limit**.

So the gauge counts your accepted free-model requests today from the local OpenCode server and compares them with the most recent measured daily limit. It updates its reference value automatically whenever a day hits the limit. It never claims to show an official number.

On the author's connection, for example, the IP accepted 581 counted free-model requests on 2026-12-29 UTC before the first `FreeUsageLimitError` at 23:40 UTC; the gauge uses that measured value until a newer exhausted day replaces it. Limits vary by day, network and load, so your own number will differ.

## How it works

- **Data source:** the local OpenCode server API only (`/api/experimental/session/stats`, `/api/session`, `/api/session/{id}/message`). No external network requests, no credentials, no direct database access.
- **Used today:** free-model assistant steps since 00:00 UTC minus free-limit refusals. Free models are recognized from `Models.List()` (`free === true` for providers `opencode` and `opencode-go`), with a model-id fallback (`*-free`, `big-pickle`).
- **Measured limit:** accepted free-model requests on the most recent past day (within the last 7 UTC days) that recorded at least one `provider.free-limit` refusal. If today gets refused, today's count becomes the new measured limit.
- **Remaining:** measured limit minus used today. If a refusal occurred today, remaining is 0. If today exceeds the measured limit without a refusal, the limit is evidently higher today and the remaining count is shown as unknown instead of a fake 0.
- **No measured day yet:** the gauge shows requests used today and waits for the first day that actually hits the limit.
- **Refresh:** increments on `session.updated` events (debounced) and every 30 seconds. Because your own requests while working also count, the number can rise while the popover is open — use **Jetzt aktualisieren** for a fresh reading.

### Gauge states

| State | Ring / text | Meaning |
|---|---|---|
| Normal (>25 % left) | default ring, `N übrig` | estimated remaining requests |
| Low (≤25 %) | yellow ring, `N übrig` | estimate is getting low |
| Critical (≤10 %) | red ring, `N übrig` | estimate is nearly used up |
| Reached today | empty red ring, `0 übrig` | a `FreeUsageLimitError` was recorded today |
| No measured limit | empty ring, `N genutzt` | requests used today; no exhausted day measured yet |
| Over measured limit | empty yellow ring, `N genutzt` | more requests than the last measured day, but no refusal yet — limit is higher today |
| API error | yellow pill, previous values kept | shows a hint row; retries automatically |

## Requirements

- **OpenCode Desktop 2.7.0 or newer** (plugin API contract `1.22`; uses `composer.toolbar` slot, `ui.progressCircle` and composer pills).
- Not usable in the terminal TUI — this is a Desktop GUI plugin.
- Tested on Windows with OpenCode Desktop 2.7.0 and `opencode/deepseek-v4.1-flash-free`. macOS and Linux use the same plugin API.

## Installation

A plugin is just its folder: `plugin.toml` + `init.js`. Pick one method.

### Option A — install script (recommended)

**PowerShell (Windows):**

```powershell
git clone https://github.com/H4nn3sUL/opencode-free-quota-gauge.git "$env:TEMP\opencode-free-quota-gauge"
& "$env:TEMP\opencode-free-quota-gauge\install.ps1"
```

**Bash (macOS / Linux):**

```bash
git clone https://github.com/H4nn3sUL/opencode-free-quota-gauge.git /tmp/opencode-free-quota-gauge
bash /tmp/opencode-free-quota-gauge/install.sh
```

### Option B — release ZIP

1. Download `free-messages-2.0.0.zip` from the [latest release](https://github.com/H4nn3sUL/opencode-free-quota-gauge/releases/latest) and extract it.
2. Either run `install.ps1` / `install.sh`, or copy the extracted `free-messages` folder into your OpenCode plugins folder (see below).

### Option C — manual copy

Copy the repository folder (or the `free-messages` folder from the release ZIP) to one of these locations:

| Location | Path |
|---|---|
| User config (all OSes) | `~/.config/opencode/plugins/free-messages/` — on Windows `%USERPROFILE%\.config\opencode\plugins\free-messages\` |
| With `OPENCODE_CONFIG_DIR` set | `%OPENCODE_CONFIG_DIR%\plugins\free-messages\` |
| Desktop data folder (optional) | `<data>/plugins/free-messages/`, e.g. `%APPDATA%\rune-opencode\plugins\free-messages\` on Windows or `~/Library/Application Support/rune-opencode/plugins/free-messages/` on macOS |

The folder must contain `plugin.toml` and `init.js`.

### Enable and verify

1. Restart OpenCode Desktop, or open **Settings → Extensions → Plugins** and reload/refresh the plugin list.
2. Make sure **Free quota gauge** (`free-messages`) is enabled. If OpenCode asks you to trust/approve the local plugin, approve it.
3. Open a session: the ring and remaining counter appear in the composer toolbar, and the pill `Gratis: …` appears above the composer.
4. If it is not visible, copy the contents of **Settings → Extensions → Plugins** or describe it in an issue.

### Manual update / uninstall

- **Update:** replace `init.js` and `plugin.toml` in the installed folder, then reload/restart OpenCode.
- **Uninstall:** delete the `free-messages` folder from the plugins directory and restart OpenCode.

## Privacy

The plugin talks only to your locally running OpenCode server. It reads aggregate usage statistics and session error messages, keeps its small cache in memory for the lifetime of the window, and writes nothing to disk. It does not read credentials, account tables or prompts, and it has no telemetry.

## Limitations

- **It is an estimate.** OpenCode can change its free limits at any time; today's real limit may be higher or lower than the last measured day.
- **It counts requests, not chat messages.** One message with several tool calls can use many requests.
- **It needs a reference day.** Until your IP has hit the free limit on at least one day with local history available, the gauge can only show how much you used, not how much remains.
- **Local history only.** Days are reconstructed from the sessions your OpenCode server can list; if the local database was recently reset, older days are not visible.
- **Bucket is shared.** Other free models and other OpenCode windows on the same IP share the same quota; the gauge sums all free-model requests it can see in the local server.
- **Reset is UTC midnight.** Retry-After values are deliberately jittered and ignored by design.

## FAQ

**Do I need to pick my model?** No. All free models (`opencode` / `opencode-go`, `free: true`) are counted together.

**Why does the count go up while I'm just chatting?** Every assistant step is a request, and these refresh queries are part of normal OpenCode usage.

**Why is the ring empty and the text says `N genutzt`?** There is no measured limit yet, or today already exceeded the previous measured limit without being refused. Both mean the remaining number is genuinely unknown.

**Does it work in the TUI?** No, this is a Desktop GUI plugin.

**Is this affiliated with OpenCode / anomalyco?** No. It is an independent community plugin, MIT licensed.

## Development

No build step. The plugin is plain CommonJS loaded directly by OpenCode Desktop:

| File | Purpose |
|---|---|
| `plugin.toml` | Plugin manifest (`id = "free-messages"`, contract `1.22`, entry `init.js`) |
| `init.js` | Gauge, pill, request accounting, learned-limit logic |
| `llms.txt` | Machine-readable summary for AI assistants |
| `install.ps1`, `install.sh` | Copy the plugin into the OpenCode plugins folder |

Quick syntax check:

```bash
node --check init.js
```

Releases are tagged `vX.Y.Z` and attach `free-messages-X.Y.Z.zip` (built from `free-messages/` plus the install scripts and docs).

## Kurzfassung (Deutsch)

**OpenCode Free Quota Gauge** zeigt in OpenCode Desktop ein rundes Kontingent-Rad mit Rest-Anzeige für Gratis-Modelle im Composer-Look, z. B. `302 übrig`, plus eine Pill `Gratis: 302 übrig` mit Details.

OpenCode veröffentlicht kein festes Tageslimit und liefert keinen Restwert (kapazitätsabhängig, pro IP, Tageswechsel 00:00 UTC). Das Plugin zählt deshalb die eigenen angenommenen Gratis-Anfragen (Modellschritte, **nicht** Chat-Nachrichten) seit 00:00 UTC und vergleicht sie mit dem zuletzt **gemessenen** Tageslimit: einem Tag, an dem tatsächlich `FreeUsageLimitError` (HTTP 429) auftrat. Auf dem Anschluss des Autors waren das am 29.12.2026 gemessene **581 Anfragen**. Erreicht du heute das Limit, wird die heutige Zahl automatisch zum neuen Messwert.

Installation: ZIP aus dem Release entpacken und `install.ps1` (Windows) bzw. `install.sh` (macOS/Linux) ausführen — oder den Ordner `free-messages` nach `~/.config/opencode/plugins/free-messages/` kopieren. Danach OpenCode Desktop neu starten und das Plugin unter **Einstellungen → Extensions → Plugins** ggf. aktivieren/bestätigen.

Einschränkung: Es ist eine **Schätzung** anhand deines eigenen gemessenen Limits, keine offizielle Zahl. Vor dem ersten erreichten Limit zeigt der Zähler nur `N genutzt`.

## License

[MIT](LICENSE) © 2026 H4nn3sUL
