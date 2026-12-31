// Free quota gauge: estimates how many free-model requests remain today from your own
// usage history. OpenCode's hosted free tier publishes no fixed daily limit and has no
// remaining-quota endpoint (the limit is capacity-dependent, counted per IP in a UTC-day
// bucket). What is observable: every assistant step is one request, and a refused request
// is stored as a provider.free-limit error. On a day that hit the limit, the accepted
// requests up to the first refusal are a direct measurement of that day's limit.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const DAY_MS = 86_400_000;
const HISTORY_DAYS = 7;
const REFRESH_SECONDS = 30;
const EVENT_DEBOUNCE_SECONDS = 2;
const MIN_REFRESH_GAP_MS = 3000;
const SESSION_PAGE_LIMIT = 50;
const MAX_SESSION_PAGES = 12;
const IDLE_PAGE_LIMIT = 100;
const MAX_IDLE_PAGES = 16;
const CONCURRENCY = 4;

/** @param {unknown} res */
function parseBody(res) {
    if (res && res.json !== undefined) return res.json;
    if (res && typeof res.text === "string" && res.text !== "") {
        try {
            return JSON.parse(res.text);
        } catch {
            return undefined;
        }
    }
    return undefined;
}

/** @param {unknown} res */
function httpError(res) {
    if (res && typeof res.error === "string" && res.error !== "") return res.error;
    if (res && res.status) return `HTTP ${res.status}`;
    return "request failed";
}

/** @param {number} ms */
function utcDayStart(ms) {
    return Math.floor(ms / DAY_MS) * DAY_MS;
}

/** @param {number} ms */
function dayKey(ms) {
    return new Date(ms).toISOString().slice(0, 10);
}

/** @param {string} key */
function shortDay(key) {
    const parts = key.split("-");
    return parts.length === 3 ? `${parts[2]}.${parts[1]}.` : key;
}

/** @param {number} n */
function num(n) {
    return String(Math.max(0, Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

/** @param {number} now */
function resetInfo(now) {
    const next = utcDayStart(now) + DAY_MS;
    const d = new Date(next);
    const pad = (n) => String(n).padStart(2, "0");
    const diff = Math.max(0, next - now);
    const hours = Math.floor(diff / 3_600_000);
    const mins = Math.floor((diff % 3_600_000) / 60_000);
    return {
        local: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
        utc: "00:00 UTC",
        inText: hours > 0 ? `${hours} h ${mins} min` : `${mins} min`,
    };
}

/** @param {ReadonlyArray<any>} items @param {number} limit @param {(item: any) => Promise<void>} fn */
async function eachLimited(items, limit, fn) {
    let index = 0;
    async function worker() {
        while (index < items.length) {
            const current = items[index];
            index += 1;
            try {
                await fn(current);
            } catch {
                // One unreadable session must not hide the others; the next refresh retries it.
            }
        }
    }
    const workers = [];
    for (let i = 0; i < Math.min(limit, items.length); i += 1) workers.push(worker());
    await Promise.all(workers);
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Models = ctx.GetService("Models");
    const changed = ctx.CreateSignal();

    /** @type {Set<string>} */
    let freeKeys = new Set();
    /** @type {Map<string, number>} completed UTC day -> free-model steps */
    const dayStepsCache = new Map();
    /** @type {Map<string, { newestSeenId?: string }>} */
    const idleStates = new Map();
    /** @type {Set<string>} */
    const refusalSeen = new Set();
    /** @type {Map<string, number>} UTC day -> free-limit refusals */
    const refusalByDay = new Map();

    const emptyState = () => ({
        rev: 0,
        loading: true,
        at: 0,
        error: "",
        todayKey: "",
        used: 0,
        refused: 0,
        limit: null,
        limitDay: "",
        remaining: null,
        over: false,
        history: [],
    });
    let state = emptyState();
    state.display = computeDisplay(state, Date.now());

    let refreshing = false;
    let queued = false;
    let timer;
    let lastRefreshAt = 0;

    function freeKeysNow() {
        /** @type {Set<string>} */
        const keys = new Set();
        try {
            for (const model of Models.List()) {
                if (!model) continue;
                const provider = model.providerId;
                if (provider !== "opencode" && provider !== "opencode-go") continue;
                if (model.free === true && typeof model.modelId === "string") {
                    keys.add(`${provider}/${model.modelId}`);
                }
            }
        } catch {
            // Fall back to the naming rule until the catalog is ready.
        }
        if (keys.size > 0) freeKeys = keys;
    }

    /** @param {any} ref */
    function isFreeModel(ref) {
        if (!ref || typeof ref.modelID !== "string" || ref.modelID === "") return false;
        const provider = typeof ref.providerID === "string" ? ref.providerID : "";
        if (provider !== "opencode" && provider !== "opencode-go") return false;
        if (freeKeys.has(`${provider}/${ref.modelID}`)) return true;
        return ref.modelID.endsWith("-free") || ref.modelID === "big-pickle";
    }

    /** @param {string} path */
    async function getJson(path) {
        const res = await Server.RequestAsync("GET", path);
        if (!res || res.ok !== true) throw new Error(httpError(res));
        return parseBody(res) || {};
    }

    /** @param {number} from @param {number} to */
    async function fetchFreeSteps(from, to) {
        const body = await getJson(
            `/api/experimental/session/stats?from=${from}&to=${to}&timezone=UTC&tools=none`,
        );
        const data = body.data || {};
        const models = Array.isArray(data.models) ? data.models : [];
        let steps = 0;
        for (const entry of models) {
            const ref = entry && entry.model;
            if (!ref) continue;
            if (!isFreeModel({ providerID: ref.providerID, modelID: ref.id })) continue;
            const n = Number(entry.steps);
            if (Number.isFinite(n) && n > 0) steps += n;
        }
        return steps;
    }

    /** @param {number} since */
    async function sessionsSince(since) {
        /** @type {any[]} */
        const sessions = [];
        let cursor = "";
        for (let page = 0; page < MAX_SESSION_PAGES; page += 1) {
            const query =
                cursor === ""
                    ? `/api/session?limit=${SESSION_PAGE_LIMIT}&order=desc`
                    : `/api/session?limit=${SESSION_PAGE_LIMIT}&cursor=${encodeURIComponent(cursor)}`;
            const body = await getJson(query);
            const list = Array.isArray(body.data) ? body.data : [];
            sessions.push(...list);
            const next = body.cursor && body.cursor.next;
            if (list.length === 0 || !next) break;
            let oldest = Infinity;
            for (const session of list) {
                const t = (session.time && (session.time.updated || session.time.created)) || 0;
                if (t > 0 && t < oldest) oldest = t;
            }
            if (oldest < since) break;
            cursor = next;
        }
        return sessions.filter((session) => {
            if (!session || typeof session.id !== "string" || session.id === "") return false;
            const t = (session.time && (session.time.updated || session.time.created)) || 0;
            return t >= since;
        });
    }

    /** @param {string} sessionId @param {any} message */
    function recordRefusal(sessionId, message) {
        const error = message && message.error;
        if (!error || error.type !== "provider.free-limit") return;
        const created = message.time && message.time.created;
        if (typeof created !== "number") return;
        const key = `${sessionId}:${message.id}`;
        if (refusalSeen.has(key)) return;
        refusalSeen.add(key);
        const day = dayKey(created);
        refusalByDay.set(day, (refusalByDay.get(day) || 0) + 1);
    }

    /** @param {string} sessionId @param {number} since */
    async function scanIdle(sessionId, since) {
        const previous = idleStates.get(sessionId) || {};
        const newestSeenId = previous.newestSeenId;
        let cursor = "";
        let newestId = newestSeenId;
        for (let page = 0; page < MAX_IDLE_PAGES; page += 1) {
            const query =
                cursor === ""
                    ? `/api/session/${encodeURIComponent(sessionId)}/message?type=idle&limit=${IDLE_PAGE_LIMIT}&order=desc`
                    : `/api/session/${encodeURIComponent(sessionId)}/message?type=idle&limit=${IDLE_PAGE_LIMIT}&cursor=${encodeURIComponent(cursor)}`;
            const body = await getJson(query);
            const list = Array.isArray(body.data) ? body.data : [];
            let stop = false;
            for (const message of list) {
                const created = message && message.time && message.time.created;
                if (typeof created !== "number") continue;
                if (created < since) {
                    stop = true;
                    continue;
                }
                if (newestSeenId !== undefined && message.id === newestSeenId) {
                    stop = true;
                    continue;
                }
                recordRefusal(sessionId, message);
            }
            if (list.length > 0 && typeof list[0].id === "string") {
                if (newestId === undefined) newestId = list[0].id;
            }
            const next = body.cursor && body.cursor.next;
            if (stop || !next || list.length === 0) break;
            cursor = next;
        }
        if (newestId !== undefined) idleStates.set(sessionId, { newestSeenId: newestId });
    }

    async function refresh() {
        if (refreshing) {
            queued = true;
            return;
        }
        refreshing = true;
        lastRefreshAt = Date.now();
        try {
            if (!Server.IsLive || !Server.IsLive()) throw new Error("Server ist nicht verbunden");
            const now = Date.now();
            const todayStart = utcDayStart(now);
            const todayKey = dayKey(todayStart);
            const historyStart = todayStart - (HISTORY_DAYS - 1) * DAY_MS;

            freeKeysNow();

            const sessions = await sessionsSince(historyStart);
            await eachLimited(sessions, CONCURRENCY, (session) => scanIdle(session.id, historyStart));

            /** @type {Array<{ key: string, steps: number }>} */
            const prevDays = [];
            for (let i = HISTORY_DAYS - 1; i >= 1; i -= 1) {
                const start = todayStart - i * DAY_MS;
                const key = dayKey(start);
                let steps = dayStepsCache.get(key);
                if (steps === undefined) {
                    steps = await fetchFreeSteps(start, start + DAY_MS);
                    dayStepsCache.set(key, steps);
                }
                prevDays.push({ key, steps });
            }
            const todaySteps = await fetchFreeSteps(todayStart, now + 1);

            const refusalsToday = refusalByDay.get(todayKey) || 0;
            const usedToday = Math.max(0, todaySteps - refusalsToday);

            /** @type {Array<{ key: string, used: number, refused: number, today: boolean }>} */
            const measured = [];
            for (const day of prevDays) {
                const refused = refusalByDay.get(day.key) || 0;
                if (refused > 0) measured.push({ key: day.key, used: Math.max(0, day.steps - refused), refused, today: false });
            }
            if (refusalsToday > 0) measured.push({ key: todayKey, used: usedToday, refused: refusalsToday, today: true });

            let lastValid = null;
            for (let i = measured.length - 1; i >= 0; i -= 1) {
                if (measured[i].used > 0) {
                    lastValid = measured[i];
                    break;
                }
            }
            const limit = lastValid ? lastValid.used : null;
            const limitDay = lastValid ? lastValid.key : "";
            const over = refusalsToday === 0 && limit !== null && usedToday > limit;
            let remaining = null;
            if (refusalsToday > 0) remaining = 0;
            else if (limit !== null) remaining = Math.max(0, limit - usedToday);

            const next = {
                ...emptyState(),
                rev: state.rev + 1,
                loading: false,
                at: now,
                error: "",
                todayKey,
                used: usedToday,
                refused: refusalsToday,
                limit,
                limitDay,
                remaining,
                over,
                history: measured.slice(-3),
            };
            next.display = computeDisplay(next, now);
            state = next;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const failed = { ...state, rev: state.rev + 1, loading: false, error: message };
            failed.display = computeDisplay(failed, Date.now());
            state = failed;
        } finally {
            refreshing = false;
            changed.Fire();
            if (queued) {
                queued = false;
                schedule(0.2);
            }
        }
    }

    /** @param {number} seconds */
    function schedule(seconds) {
        if (timer !== undefined) return;
        timer = task.delay(seconds, () => {
            timer = undefined;
            const wait = MIN_REFRESH_GAP_MS - (Date.now() - lastRefreshAt);
            if (wait > 0) {
                schedule(wait / 1000);
                return;
            }
            void refresh();
        });
    }

    function computeDisplay(s, now) {
        const reset = resetInfo(now);
        const errorNote = s.error ? ` Aktualisierung fehlgeschlagen: ${s.error}` : "";
        const refreshRow = {
            id: "refresh",
            label: s.loading && s.at > 0 ? "Aktualisiere \u2026" : "Jetzt aktualisieren",
            icon: "refresh",
            run: () => {
                void refresh();
            },
        };

        if (s.at === 0) {
            if (s.error) {
                return {
                    mode: "failing",
                    gaugeVisible: false,
                    pillLabel: "Gratis: ?",
                    tone: "warning",
                    title: "Gratis-Kontingent konnte nicht geladen werden",
                    help: `Konnte das Gratis-Kontingent nicht laden: ${s.error}`,
                    ringPct: 0,
                    ringColor: undefined,
                    ringTrack: undefined,
                    gaugeText: "",
                    rows: [{ id: "error", label: "Fehler", detail: s.error }, refreshRow],
                };
            }
            return {
                mode: "loading",
                gaugeVisible: false,
                pillLabel: "Gratis: \u2026",
                tone: undefined,
                title: "Gratis-Kontingent wird geladen",
                help: "Gratis-Kontingent wird geladen \u2026",
                ringPct: 0,
                ringColor: undefined,
                ringTrack: undefined,
                gaugeText: "",
                rows: [{ id: "load", label: "Status", detail: "lade \u2026" }],
            };
        }

        const reached = s.refused > 0;
        const mode = reached ? "reached" : s.limit === null ? "unknown" : s.over ? "over" : "ok";
        const remainingPct = s.limit && s.limit > 0 && s.remaining !== null ? (s.remaining / s.limit) * 100 : 0;

        let tone;
        let ringPct = 0;
        let ringColor;
        let ringTrack;
        let pillLabel;
        let gaugeText;

        if (reached) {
            pillLabel = "Gratis: 0 \u00fcbrig";
            gaugeText = "0 \u00fcbrig";
            tone = "danger";
            ringPct = 0;
            ringColor = "status-danger";
            ringTrack = "status-danger";
        } else if (s.limit === null) {
            pillLabel = `Gratis: ${num(s.used)} genutzt`;
            gaugeText = `${num(s.used)} genutzt`;
            tone = undefined;
            ringPct = 0;
            ringColor = undefined;
            ringTrack = undefined;
        } else if (s.over) {
            pillLabel = `Gratis: ${num(s.used)} genutzt`;
            gaugeText = `${num(s.used)} genutzt`;
            tone = "warning";
            ringPct = 0;
            ringColor = undefined;
            ringTrack = "status-warning";
        } else {
            pillLabel = `Gratis: ${num(s.remaining)} \u00fcbrig`;
            gaugeText = `${num(s.remaining)} \u00fcbrig`;
            ringPct = Math.max(0, Math.min(100, remainingPct));
            if (remainingPct <= 10) {
                tone = "danger";
                ringColor = "status-danger";
            } else if (remainingPct <= 25) {
                tone = "warning";
                ringColor = "status-warning";
            } else {
                tone = undefined;
                ringColor = undefined;
            }
            ringTrack = undefined;
        }
        if (s.error && tone !== "danger") tone = "warning";

        /** @type {Array<{ id: string, label: string, detail: string }>} */
        const rows = [];
        rows.push({
            id: "used",
            label: "Heute verbraucht",
            detail: `${num(s.used)} ${s.used === 1 ? "Anfrage" : "Anfragen"}`,
        });
        if (s.limit === null) {
            rows.push({ id: "limit", label: "Tageslimit", detail: "noch nicht gemessen" });
            rows.push({ id: "left", label: "Verbleibend", detail: "unbekannt" });
        } else {
            const limitLabel = reached && s.limitDay === s.todayKey ? "Tageslimit (heute gemessen)" : "Tageslimit (gemessen)";
            rows.push({
                id: "limit",
                label: limitLabel,
                detail: `${num(s.limit)} Anfragen \u00b7 ${shortDay(s.limitDay)}`,
            });
            if (reached) rows.push({ id: "left", label: "Verbleibend", detail: "0 \u00b7 Limit erreicht" });
            else if (s.over) rows.push({ id: "left", label: "Verbleibend", detail: "unbekannt \u00b7 heute \u00fcber Messwert" });
            else rows.push({ id: "left", label: "Verbleibend (gesch\u00e4tzt)", detail: `${num(s.remaining)} Anfragen` });
        }
        if (s.refused > 0) {
            rows.push({
                id: "refused",
                label: "Abgelehnt heute",
                detail: `${num(s.refused)}\u00d7 FreeUsageLimitError (429)`,
            });
        }
        if (s.history.length > 0) {
            rows.push({
                id: "history",
                label: "Gemessene Limits",
                detail: s.history.map((d) => `${shortDay(d.key)} ${num(d.used)}`).join(" \u00b7 "),
            });
        }
        rows.push({
            id: "reset",
            label: "Reset",
            detail: `${reset.local} Uhr (${reset.utc}) \u00b7 in ${reset.inText}`,
        });
        if (s.error) rows.push({ id: "error", label: "Hinweis", detail: s.error });
        rows.push(refreshRow);

        let help;
        let title;
        if (reached) {
            title = `Gratis-Limit erreicht (${num(s.used)} Anfragen heute)`;
            help = `Tageslimit erreicht: ${num(s.used)} Anfragen wurden heute angenommen, danach hat der Gratis-Dienst mit FreeUsageLimitError abgelehnt. Reset um ${reset.local} Uhr (${reset.utc}), also in ${reset.inText}.${errorNote}`;
        } else if (mode === "unknown") {
            title = `Gratis: ${num(s.used)} Anfragen heute verbraucht`;
            help = `Heute verbraucht: ${num(s.used)} Anfragen (Modellschritte). F\u00fcr eine Restanzeige fehlt noch ein Tag, an dem das Gratis-Limit tats\u00e4chlich erreicht wurde. OpenCode ver\u00f6ffentlicht kein festes Limit; es h\u00e4ngt von der Auslastung ab. Reset um ${reset.local} Uhr (${reset.utc}).${errorNote}`;
        } else if (mode === "over") {
            title = `Gratis: ${num(s.used)} Anfragen \u2013 mehr als der Messwert ${num(s.limit)}`;
            help = `Heute schon ${num(s.used)} Anfragen \u2013 mehr als der zuletzt gemessene Tageswert von ${num(s.limit)} (${shortDay(s.limitDay)}), ohne Ablehnung. Das Limit ist heute also h\u00f6her; wie viel \u00fcbrig bleibt, ist bis zur n\u00e4chsten Ablehnung unbekannt. Reset um ${reset.local} Uhr (${reset.utc}).${errorNote}`;
        } else {
            title = `Gesch\u00e4tzt: ${num(s.remaining)} von ${num(s.limit)} Anfragen \u00fcbrig (Limit gemessen am ${shortDay(s.limitDay)})`;
            help = `Gesch\u00e4tzt aus dem zuletzt gemessenen Tageslimit: ${num(s.limit)} Anfragen (${shortDay(s.limitDay)}). Heute verbraucht: ${num(s.used)} \u2192 noch etwa ${num(s.remaining)} \u00fcbrig. Gez\u00e4hlt werden Modellschritte aller Gratis-Modelle, nicht Chat-Nachrichten. OpenCode ver\u00f6ffentlicht kein festes Limit (kapazit\u00e4tsabh\u00e4ngig, pro IP, Tageswechsel um 00:00 UTC). Reset um ${reset.local} Uhr (${reset.inText}).${errorNote}`;
        }

        return {
            mode,
            gaugeVisible: true,
            pillLabel,
            tone,
            title,
            help,
            ringPct,
            ringColor,
            ringTrack,
            gaugeText,
            rows,
        };
    }

    Server.OnEvent("session.updated", { allServers: true }).Connect(() => {
        schedule(EVENT_DEBOUNCE_SECONDS);
    });

    task.spawn(async () => {
        await refresh();
        while (!task.signal.aborted) {
            await task.wait(REFRESH_SECONDS);
            if (task.signal.aborted) return;
            await refresh();
        }
    });

    ctx.AddSlot({
        id: "free-quota-gauge",
        at: "composer.toolbar",
        order: 40,
        render: (view) => {
            const s = state;
            const d = s.display;
            if (!d || !d.gaugeVisible) return null;
            return view.Memo("free-quota-gauge", `${changed.Version()}:${s.rev}:${s.error}`, () => {
                /** @type {any} */
                const ringProps = {
                    appearance: "indicator",
                    size: 16,
                    strokeWidth: 2,
                    percentage: d.ringPct,
                    overlay: "surface-press",
                };
                if (d.ringColor) ringProps.progress = d.ringColor;
                if (d.ringTrack) ringProps.track = d.ringTrack;
                return ui.row(
                    { key: "free-quota-gauge", gap: 6, align: "center", help: d.help },
                    [
                        ui.progressCircle(ringProps),
                        ui.text(d.gaugeText, {
                            size: 12,
                            color: "text-weak",
                            tabular: true,
                            noWrap: true,
                        }),
                    ],
                );
            });
        },
    });

    ctx.AddComposerPill({
        id: "free-messages",
        order: 20,
        show: (props) => {
            if (!props.sessionId) return null;
            const d = state.display;
            if (!d) return null;
            return {
                label: d.pillLabel,
                icon: "usage",
                tone: d.tone,
                title: d.title,
                rows: d.rows,
            };
        },
    });
});
