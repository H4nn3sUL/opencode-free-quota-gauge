# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [2.0.0] - 2026-12-31

### Added

- Circular quota gauge in the OpenCode Desktop composer toolbar (`composer.toolbar` slot) using `ui.progressCircle` plus a live remaining-request counter.
- Composer pill with detailed popover: requests used today, measured daily limit (with date), estimated remaining, refusal count, measured-limit history, reset countdown and a manual refresh action.
- Estimation model that learns your daily free-model limit from days on which OpenCode actually refused a request with `provider.free-limit` (HTTP 429), and counts accepted free-model requests (assistant steps across all free models) since 00:00 UTC.
- Explicit states for "no measured limit yet", "today exceeded last measured limit without refusal", "limit reached today" and API errors, so the gauge never presents a guess as an official number.
- Incremental per-session scanning of refusal errors with caching of completed days, debounced refresh on `session.updated` events and a 30-second refresh loop.
- Documentation in English and German, `llms.txt` for AI assistants, and install scripts for PowerShell and POSIX shells.

### Changed

- Replaced the previous prompt-counting local prototype (`v1.0.0`), which showed "not published / not available", with an actually computed estimate.
- German UI labels and accessible title/help texts.

[2.0.0]: https://github.com/H4nn3sUL/opencode-free-quota-gauge/releases/tag/v2.0.0
