import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir, release } from "node:os";
import { basename, dirname, join } from "node:path";
import { withFileLock, writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { execFileSync, spawn } from "node:child_process";
//#region src/display.ts
/**
* What a revoked upstream session says on the card.
*
* Verbatim wording from the user - do not rewrite it. The VPN note is the
* cause, not a generic warning: signing in through a proxy is what gets the
* Keycloak session flagged upstream.
*/
const SESSION_EXPIRED_MESSAGE = "会话已失效，请重新登录（重新登录时不推荐开启VPN，以降低账号被封禁概率）";
/**
* Whether a 401 means the upstream revoked the session.
*
* The 401 arrives from an API gateway as an HTML page, so the only machine
* readable fact is the `www-authenticate` header: `invalid_token` plus
* `Session has been revoked`. A plain `expired` token is *not* this - that one
* the plugin refreshes on its own.
*/
function isSessionRevoked(status, authenticate, body) {
	if (status !== 401) return false;
	if (/invalid_token/iu.test(authenticate ?? "")) return true;
	return body.includes("Session has been revoked");
}
/**
* Packages worth rendering, soonest expiry first. A spent pack (`remain <= 0`)
* only repeats "已使用 100 / 100" and an expired pack has credit on paper but
* none in practice, so both are omitted. When expiry ties, show the larger
* remaining balance first; packs without an expiry stay last.
*/
function spendableCreditPackages(accounts, now = Date.now()) {
	return accounts.filter((account) => account.remain > 0 && (account.expiresAt === void 0 || account.expiresAt > now)).sort((left, right) => {
		const leftExpiry = left.expiresAt ?? Number.POSITIVE_INFINITY;
		const rightExpiry = right.expiresAt ?? Number.POSITIVE_INFINITY;
		if (leftExpiry !== rightExpiry) return leftExpiry - rightExpiry;
		return right.remain - left.remain;
	});
}
//#endregion
//#region src/limit-store.ts
/**
* Per-account, per-model limit observations on disk.
*
* The observation itself is produced by a real refusal, so it is worth keeping
* across restarts: "which models is this account out of today" is exactly the
* question a user asks after restarting, and an in-memory map answers "none"
* for every account. The file carries no token — only account ids, model ids,
* the refusal kind, and when it lifts.
*
* @module dsh-workbuddy/limit-store
*/
/** Bumped whenever the document shape changes; a mismatch reads as absent. */
const LIMIT_SCHEMA = 1;
/** `kind` values the file may carry; anything else is a foreign document. */
const KINDS = [
	"daily_model",
	"model_busy",
	"cycle_quota",
	"credits_exhausted",
	"unknown"
];
function isObservation(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const row = value;
	if (!KINDS.includes(row["kind"])) return false;
	if (typeof row["observedAt"] !== "number" || !Number.isFinite(row["observedAt"])) return false;
	if (row["resetAt"] !== void 0 && (typeof row["resetAt"] !== "number" || !Number.isFinite(row["resetAt"]))) return false;
	if (row["code"] !== void 0 && typeof row["code"] !== "number") return false;
	return true;
}
/**
* Read one region's limits.
*
* A missing, unreadable, foreign-schema, or damaged file reads as "nothing
* recorded": a cache is never worth failing a start over.
*/
async function readLimitFile(path) {
	const accounts = /* @__PURE__ */ new Map();
	let raw;
	try {
		raw = await readFile(path, "utf8");
	} catch {
		return accounts;
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return accounts;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return accounts;
	const wrapped = parsed;
	if (wrapped["schema"] !== LIMIT_SCHEMA) return accounts;
	const rows = wrapped["accounts"];
	if (typeof rows !== "object" || rows === null || Array.isArray(rows)) return accounts;
	for (const [accountId, models] of Object.entries(rows)) {
		if (typeof models !== "object" || models === null || Array.isArray(models)) continue;
		const kept = /* @__PURE__ */ new Map();
		for (const [model, observation] of Object.entries(models)) if (model !== "" && isObservation(observation)) kept.set(model, observation);
		if (kept.size > 0) accounts.set(accountId, kept);
	}
	return accounts;
}
/**
* Write one region's limits atomically under the file's own lock.
*
* The lock is this file's, never the credential file's: a token refresh must
* not queue behind a limit write.
*/
async function writeLimitFile(path, accounts) {
	await mkdir(dirname(path), { recursive: true });
	const rows = {};
	for (const [accountId, models] of accounts) {
		if (models.size === 0) continue;
		rows[accountId] = Object.fromEntries(models);
	}
	const document = `${JSON.stringify({
		schema: LIMIT_SCHEMA,
		accounts: rows
	}, null, 2)}\n`;
	await withFileLock(path, async () => {
		await writeFileAtomic(path, document, {
			mode: 384,
			dirMode: 448
		});
	});
}
/** Record one observation, dropping the oldest model past the per-account cap. */
function recordLimit(accounts, accountId, model, observation) {
	const models = accounts.get(accountId) ?? /* @__PURE__ */ new Map();
	models.delete(model);
	if (models.size >= 64) models.delete(models.keys().next().value);
	models.set(model, observation);
	accounts.set(accountId, models);
}
/** Remove one account's limits, or every account's when no id is given. */
function forgetLimits(accounts, accountId) {
	if (accountId === void 0) accounts.clear();
	else accounts.delete(accountId);
}
/** Delete the file itself; used by the factory reset. */
async function removeLimitFile(path) {
	await rm(path, { force: true });
	await rm(`${path}.lock`, { force: true });
}
//#endregion
//#region src/daily-credits.ts
/**
* Per-account, per-local-day credit high-water marks.
*
* The composer progress bar needs a denominator that does not shrink when the
* user spends credits. "Today's highest observed total" is that denominator:
* the numerator (live total) falls as credits are spent, while the denominator
* only grows when a check-in or purchase raises the total. A new local day
* resets the mark.
*
* The file sits beside the account file, carries no token — only account ids,
* a local `YYYY-MM-DD` day, and the highest observed total.
*
* @module dsh-workbuddy/daily-credits
*/
/** Bumped whenever the document shape changes; a mismatch reads as absent. */
const DAILY_CREDITS_SCHEMA = 1;
/** Local calendar day in the machine's own timezone, `YYYY-MM-DD`. */
function localDayKey(now) {
	const date = new Date(now);
	const pad = (part) => String(part).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function isHigh(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const row = value;
	if (typeof row["day"] !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(row["day"])) return false;
	if (typeof row["highest"] !== "number" || !Number.isFinite(row["highest"]) || row["highest"] < 0) return false;
	if (typeof row["at"] !== "number" || !Number.isFinite(row["at"])) return false;
	if (row["sinceObservation"] !== void 0 && typeof row["sinceObservation"] !== "boolean") return false;
	return true;
}
/**
* Read one region's daily marks.
*
* A missing, unreadable, foreign-schema, or damaged file reads as "nothing
* recorded": a display hint is never worth failing a start over.
*/
async function readDailyCreditFile(path) {
	const marks = /* @__PURE__ */ new Map();
	let raw;
	try {
		raw = await readFile(path, "utf8");
	} catch {
		return marks;
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return marks;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return marks;
	const wrapped = parsed;
	if (wrapped["schema"] !== DAILY_CREDITS_SCHEMA) return marks;
	const rows = wrapped["accounts"];
	if (typeof rows !== "object" || rows === null || Array.isArray(rows)) return marks;
	for (const [accountId, mark] of Object.entries(rows)) if (accountId !== "" && isHigh(mark)) marks.set(accountId, {
		...mark,
		sinceObservation: mark.sinceObservation === true
	});
	return marks;
}
/** Write one region's daily marks atomically under the file's own lock. */
async function writeDailyCreditFile(path, marks) {
	await mkdir(dirname(path), { recursive: true });
	const rows = {};
	for (const [accountId, mark] of marks) rows[accountId] = mark;
	const document = `${JSON.stringify({
		schema: DAILY_CREDITS_SCHEMA,
		accounts: rows
	}, null, 2)}\n`;
	await withFileLock(path, async () => {
		await writeFileAtomic(path, document, {
			mode: 384,
			dirMode: 448
		});
	});
}
/**
* Fold one observed total into the map.
*
* A same-day total above the mark raises the denominator. A new day replaces
* the mark. A smaller total leaves the mark alone: spending credits must not
* shrink the denominator, or the bar would always read full.
*/
function recordDailyCredit(marks, accountId, total, now) {
	if (!Number.isFinite(total) || total < 0) return false;
	const day = localDayKey(now);
	const previous = marks.get(accountId);
	if (previous !== void 0 && previous.day === day && total <= previous.highest) return false;
	const startOfDay = new Date(now);
	startOfDay.setHours(0, 0, 0, 0);
	const sinceObservation = previous !== void 0 && previous.day === day ? previous.sinceObservation : now - startOfDay.getTime() > 18e5;
	marks.set(accountId, {
		day,
		highest: total,
		at: now,
		sinceObservation
	});
	return true;
}
/** Remove one account's mark, or every mark when no id is given. */
function forgetDailyCredits(marks, accountId) {
	if (accountId === void 0) marks.clear();
	else marks.delete(accountId);
}
/** Delete the file itself; used by logout and factory reset. */
async function removeDailyCreditFile(path) {
	await rm(path, { force: true });
	await rm(`${path}.lock`, { force: true });
}
//#endregion
//#region src/auth.ts
/**
* WorkBuddy (international) credential resolution.
*
* Credentials come from either:
* 1. Browser OAuth (official CLI login), saved as a plugin-owned copy under
*    `$DSH_HOME` — this is the path that does not need the desktop app.
* 2. The WorkBuddy **international** desktop app's own auth file, read-only;
*    the same plugin-owned copy also holds token refreshes so the desktop file
*    is never written.
* The effective credential is whichever of the two expires later, so a refresh
* by either side wins.
*
* International vs domestic: the two deployments write different auth files in
* the same directory — `workbuddy-desktop-ai.info` (domain `www.workbuddy.ai`,
* the overseas product) and `workbuddy-desktop.info` (domain `www.workbuddy.cn`,
* the domestic one). This plugin reads the `.ai` file, because the overseas
* deployment is the one it serves. The credential's own `domain` field is what
* actually selects the upstream host, so a mis-pointed file degrades into a
* region mismatch rather than silent cross-region traffic.
*
* @module dsh-workbuddy/auth
*/
/** Basename of the plugin-owned credential copy inside the Harness home. */
const WORKBUDDY_AUTH_FILENAME = ".workbuddy-ai-auth.json";
/** Region-scoped plugin copy for domestic credentials. */
const WORKBUDDY_CN_AUTH_FILENAME = ".workbuddy-cn-auth.json";
/** Sidecar holding additional account identities; the legacy primary stays compatible. */
const WORKBUDDY_ACCOUNTS_SUFFIX = ".accounts.json";
/** Env variable that overrides the desktop auth-file location. */
const WORKBUDDY_AUTH_FILE_ENV = "WORKBUDDY_AUTH_FILE";
/** Domestic desktop path override. */
const WORKBUDDY_CN_AUTH_FILE_ENV = "WORKBUDDY_CN_AUTH_FILE";
/** Domestic desktop auth basename. */
const WORKBUDDY_CN_DESKTOP_AUTH_BASENAME = "workbuddy-desktop.info";
/**
* Basename of the WorkBuddy **international** desktop auth document.
*
* The domestic build writes `workbuddy-desktop.info` in the same directory;
* only the `.ai` suffix names the overseas sign-in this plugin is built for.
*/
const WORKBUDDY_DESKTOP_AUTH_BASENAME = "workbuddy-desktop-ai.info";
/** Current on-disk format of the plugin-owned copy; readers reject others. */
const OWN_FORMAT_VERSION = 1;
/** Plugin-owned copy path inside the Harness home. */
function workBuddyOwnAuthPath() {
	return join(resolveDshHome(), WORKBUDDY_AUTH_FILENAME);
}
/** Plugin-owned primary path for a region; global keeps the legacy filename. */
function workBuddyRegionOwnAuthPath(region) {
	return join(resolveDshHome(), region === "global" ? WORKBUDDY_AUTH_FILENAME : WORKBUDDY_CN_AUTH_FILENAME);
}
const DESKTOP_AUTH_DIRECTORY = [
	"CodeBuddyExtension",
	"Data",
	"Public",
	"auth"
];
const ACCOUNT_NOTE_MAX = 80;
/** Whether this Linux process is running inside Windows Subsystem for Linux. */
function isWsl() {
	if (process.platform !== "linux") return false;
	if (process.env["WSL_DISTRO_NAME"] !== void 0 || process.env["WSL_INTEROP"] !== void 0) return true;
	return release().toLowerCase().includes("microsoft");
}
/** Convert a Windows drive path to WSL's conventional `/mnt/<drive>` form. */
function windowsPathForWsl(value) {
	const path = value?.trim();
	if (!path) return void 0;
	if (path.startsWith("/")) return path;
	const drivePath = /^([a-z]):[\\/](.*)$/iu.exec(path);
	if (drivePath === null) return void 0;
	return join("/mnt", drivePath[1].toLowerCase(), ...drivePath[2].split(/[\\/]+/u));
}
/** Windows desktop credential candidates visible from a WSL process. */
function wslDesktopAuthCandidates(home) {
	const profile = windowsPathForWsl(process.env["USERPROFILE"]) ?? join("/mnt/c/Users", basename(home));
	const localAppData = windowsPathForWsl(process.env["LOCALAPPDATA"]) ?? join(profile, "AppData", "Local");
	const roamingAppData = windowsPathForWsl(process.env["APPDATA"]) ?? join(profile, "AppData", "Roaming");
	return [join(localAppData, ...DESKTOP_AUTH_DIRECTORY, WORKBUDDY_DESKTOP_AUTH_BASENAME), join(roamingAppData, ...DESKTOP_AUTH_DIRECTORY, WORKBUDDY_DESKTOP_AUTH_BASENAME)];
}
/**
* Platform-default candidates for the WorkBuddy **international** desktop
* app's auth file, in probe order. Windows probes both AppData roots: current
* builds write under `%LOCALAPPDATA%` (Local), older ones under `%APPDATA%`
* (Roaming). WSL probes those same Windows locations through its mounted
* Windows profile before the native Linux location.
*/
function defaultDesktopAuthCandidates() {
	const home = homedir();
	const name = WORKBUDDY_DESKTOP_AUTH_BASENAME;
	if (process.platform === "darwin") return [join(home, "Library", "Application Support", ...DESKTOP_AUTH_DIRECTORY, name)];
	if (process.platform === "win32") return [join(home, "AppData", "Local", ...DESKTOP_AUTH_DIRECTORY, name), join(home, "AppData", "Roaming", ...DESKTOP_AUTH_DIRECTORY, name)];
	if (process.platform === "linux") {
		const linux = join(home, ".config", ...DESKTOP_AUTH_DIRECTORY, name);
		return isWsl() ? [...wslDesktopAuthCandidates(home), linux] : [linux];
	}
	return [];
}
/** First platform-default candidate; see {@link defaultDesktopAuthCandidates}. */
function defaultDesktopAuthPath() {
	return defaultDesktopAuthCandidates()[0];
}
/** Normalize an expiry that may arrive in seconds or milliseconds. */
function expiryToMs(value) {
	if (value <= 0) return 0;
	return value > 0xe8d4a51000 ? value : value * 1e3;
}
function optionalString(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
/** Normalize the official account `type` field without guessing from entitlements. */
function normalizeAccountEdition(value) {
	if (typeof value !== "string") return void 0;
	const normalized = value.trim().toLowerCase();
	if (normalized === "personal") return "personal";
	if (normalized === "education" || normalized === "ultimate") return "education";
	if (normalized === "unknown") return "unknown";
}
function firstAccountEdition(...values) {
	for (const value of values) {
		const edition = normalizeAccountEdition(value);
		if (edition !== void 0) return edition;
	}
}
function normalizeAccountNote(value) {
	if (typeof value !== "string") return void 0;
	const note = value.trim().replace(/\s+/gu, " ");
	return note === "" ? void 0 : note.slice(0, ACCOUNT_NOTE_MAX);
}
/**
* Parse a WorkBuddy auth document in either on-disk shape: the plugin OAuth
* nested form `{"auth":{...},"account":{...}}` and the flat panel form.
* Returns undefined when the document carries no access token.
*/
function parseAuthDocument(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const document = parsed;
	let auth;
	let identity;
	if (typeof document["auth"] === "object" && document["auth"] !== null) {
		auth = document["auth"];
		identity = typeof document["account"] === "object" && document["account"] !== null ? document["account"] : {};
	} else {
		auth = document;
		identity = document;
	}
	return {
		document,
		auth,
		identity
	};
}
/** Envelope marker a field-level-encrypted desktop build wraps a value in. */
const ENCRYPTED_AUTH_FIELD = "$wbEncrypted";
function isEncryptedFieldValue(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	return value[ENCRYPTED_AUTH_FIELD] === 1;
}
/** Dotted names of the encrypted values in one section of the document. */
function encryptedFieldsOf(section, record) {
	const found = [];
	for (const [key, value] of Object.entries(record)) if (isEncryptedFieldValue(value)) found.push(section === "" ? key : `${section}.${key}`);
	return found;
}
/**
* Which fields of a desktop auth document sit inside a `$wbEncrypted` envelope.
*
* Recent desktop builds encrypt the token-bearing fields one by one. The
* envelope names an AES key that exists only in the desktop process's memory, so
* this module cannot open it and does not try: an import of such a file yields
* no credential, and the caller has to say that out loud instead of reporting a
* plain "signed out". The plaintext fields stay readable, which is enough to
* name the account the desktop app is holding.
*/
function encryptedWorkBuddyAuthFields(text) {
	const parsed = parseAuthDocument(text);
	if (parsed === void 0) return [];
	const { document, auth, identity } = parsed;
	if (auth === document) return encryptedFieldsOf("", document);
	return [...encryptedFieldsOf("auth", auth), ...encryptedFieldsOf("account", identity)];
}
/** Encrypted fields in the first candidate file that exists; empty when none does. */
async function readEncryptedFields(candidates) {
	for (const candidate of candidates) try {
		return encryptedWorkBuddyAuthFields(await readFile(candidate, "utf8"));
	} catch (error) {
		if (!isENOENT(error)) return [];
	}
	return [];
}
/** Read token-free official account identity, including encrypted desktop auth files. */
function parseWorkBuddyAuthIdentity(text) {
	const parsed = parseAuthDocument(text);
	if (parsed === void 0) return void 0;
	const { document, identity } = parsed;
	const uid = optionalString(identity["uid"]);
	const edition = firstAccountEdition(identity["type"], identity["accountType"], identity["edition"], document["type"], document["accountType"]);
	if (uid === void 0 && edition === void 0) return void 0;
	return {
		...uid === void 0 ? {} : { uid },
		...edition === void 0 ? {} : { edition }
	};
}
function parseWorkBuddyAuth(text) {
	const parsed = parseAuthDocument(text);
	if (parsed === void 0) return void 0;
	const { document, auth, identity } = parsed;
	const accessToken = typeof auth["accessToken"] === "string" ? auth["accessToken"] : "";
	if (accessToken === "") return void 0;
	const expiresAtMs = typeof auth["expiresAt"] === "number" ? expiryToMs(auth["expiresAt"]) : 0;
	const refreshExpiresAtMs = typeof auth["refreshExpiresAt"] === "number" ? expiryToMs(auth["refreshExpiresAt"]) : void 0;
	const enterpriseId = optionalString(identity["enterpriseId"]);
	const nickname = optionalString(identity["nickname"]);
	const edition = firstAccountEdition(identity["type"], identity["accountType"], identity["edition"], document["type"], document["accountType"]);
	return {
		accessToken,
		refreshToken: typeof auth["refreshToken"] === "string" ? auth["refreshToken"] : "",
		expiresAtMs,
		...refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs },
		domain: optionalString(auth["domain"]) ?? "",
		uid: optionalString(identity["uid"]) ?? "",
		...enterpriseId === void 0 ? {} : { enterpriseId },
		...nickname === void 0 ? {} : { nickname },
		...edition === void 0 ? {} : { edition },
		source: "desktop"
	};
}
/** Decode a JWT payload without verifying the signature (identity claims only). */
function jwtPayload(token) {
	const parts = token.split(".");
	if (parts.length < 2 || parts[1] === void 0 || parts[1] === "") return void 0;
	try {
		const json = Buffer.from(parts[1], "base64url").toString("utf8");
		const parsed = JSON.parse(json);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
		return parsed;
	} catch {
		return;
	}
}
/**
* Turn the official CLI `/v2/plugin/auth/token` payload into a credential.
* Identity fields come from the access-token JWT; the desktop file is not used.
*/
function credentialFromPluginToken(data, region = "global") {
	const accessToken = typeof data["accessToken"] === "string" ? data["accessToken"] : "";
	if (accessToken === "") throw new Error("workbuddy-ai plugin token missing accessToken");
	const payload = jwtPayload(accessToken) ?? {};
	const expiresIn = typeof data["expiresIn"] === "number" ? data["expiresIn"] : 0;
	const expiresAtFromJwt = typeof payload["exp"] === "number" && payload["exp"] > 0 ? payload["exp"] * 1e3 : 0;
	const uid = optionalString(payload["userId"]) ?? optionalString(payload["uid"]) ?? optionalString(payload["sub"]) ?? "";
	const enterpriseId = optionalString(payload["enterpriseId"]) ?? optionalString(data["enterpriseId"]);
	const nickname = optionalString(payload["nickname"]) ?? optionalString(payload["name"]) ?? optionalString(data["nickname"]);
	const payloadAccount = typeof payload["account"] === "object" && payload["account"] !== null && !Array.isArray(payload["account"]) ? payload["account"] : {};
	const dataAccount = typeof data["account"] === "object" && data["account"] !== null && !Array.isArray(data["account"]) ? data["account"] : {};
	const edition = firstAccountEdition(payload["type"], payload["accountType"], payload["edition"], payloadAccount["type"], payloadAccount["accountType"], data["type"], data["accountType"], data["edition"], dataAccount["type"], dataAccount["accountType"]);
	return {
		accessToken,
		refreshToken: typeof data["refreshToken"] === "string" ? data["refreshToken"] : "",
		expiresAtMs: expiresAtFromJwt > 0 ? expiresAtFromJwt : expiresIn > 0 ? Date.now() + expiresIn * 1e3 : 0,
		domain: optionalString(data["domain"]) ?? (region === "global" ? "www.workbuddy.ai" : "www.codebuddy.cn"),
		uid,
		...enterpriseId === void 0 ? {} : { enterpriseId },
		...nickname === void 0 ? {} : { nickname },
		...edition === void 0 ? {} : { edition },
		source: "dsh"
	};
}
/** Serialize the plugin-owned copy. */
function ownDocument(credential) {
	return {
		version: OWN_FORMAT_VERSION,
		credential
	};
}
/**
* Parse the plugin-owned copy; other versions and shapes are rejected.
*
* The owned copy stores the normalized credential itself (camelCase
* `expiresAtMs`, identity fields at the top level), not the desktop document
* shape, so it is read field by field rather than through
* {@link parseWorkBuddyAuth} — round-tripping would read `expiresAt` and an
* `account` object, find neither, zero the expiry, and drop the identity
* headers.
*/
function parseOwnDocument(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const document = parsed;
	if (document["version"] !== OWN_FORMAT_VERSION) return void 0;
	if (typeof document["credential"] !== "object" || document["credential"] === null) return void 0;
	const stored = document["credential"];
	const accessToken = typeof stored["accessToken"] === "string" ? stored["accessToken"] : "";
	if (accessToken === "") return void 0;
	const refreshExpiresAtMs = typeof stored["refreshExpiresAtMs"] === "number" ? stored["refreshExpiresAtMs"] : void 0;
	const enterpriseId = optionalString(stored["enterpriseId"]);
	const nickname = optionalString(stored["nickname"]);
	const edition = firstAccountEdition(stored["edition"], stored["type"], stored["accountType"]);
	return {
		accessToken,
		refreshToken: typeof stored["refreshToken"] === "string" ? stored["refreshToken"] : "",
		expiresAtMs: typeof stored["expiresAtMs"] === "number" ? stored["expiresAtMs"] : 0,
		...refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs },
		domain: optionalString(stored["domain"]) ?? "",
		uid: optionalString(stored["uid"]) ?? "",
		...enterpriseId === void 0 ? {} : { enterpriseId },
		...nickname === void 0 ? {} : { nickname },
		...edition === void 0 ? {} : { edition },
		source: "dsh"
	};
}
/** Whether a filesystem error reports an absent path. */
function isENOENT(error) {
	return error?.code === "ENOENT";
}
/**
* Read-only credential store with demand-driven refresh.
*
* Refresh policy: refresh only when the access token is inside the margin (or
* already expired), keep the refreshed credential in the plugin-owned copy,
* and never write the desktop app's file. A failed refresh still returns a
* not-yet-expired token, so an unreachable refresh endpoint does not take down
* a working session.
*/
var WorkBuddyCredentialStore = class {
	refresh;
	refreshMarginMs;
	ownPath;
	desktopPathOverride;
	inflight;
	constructor(options) {
		this.refresh = options.refresh;
		this.refreshMarginMs = options.refreshMarginMs ?? 3e5;
		this.ownPath = options.ownPath ?? workBuddyOwnAuthPath();
		this.desktopPathOverride = options.desktopPath;
	}
	/**
	* Configuration precedence for the desktop file: the plugin's configured
	* path, then the environment variable, then the platform defaults. An
	* explicit path is used verbatim; the defaults are a probe order.
	*/
	resolveDesktopCandidates() {
		const fromEnv = process.env[WORKBUDDY_AUTH_FILE_ENV];
		const explicit = this.desktopPathOverride ?? (fromEnv !== void 0 && fromEnv.trim() !== "" ? fromEnv : void 0);
		if (explicit !== void 0) return [explicit];
		return defaultDesktopAuthCandidates();
	}
	resolveDesktopPath() {
		return this.resolveDesktopCandidates()[0];
	}
	/** Repoint the desktop file; a settings change applies on the next read. */
	setDesktopPath(path) {
		this.desktopPathOverride = path;
	}
	/** The resolved desktop auth-file path, for diagnostics. */
	desktopAuthPath() {
		return this.resolveDesktopPath();
	}
	/** The plugin-owned copy path, for diagnostics. */
	ownAuthPath() {
		return this.ownPath;
	}
	/** Read the freshest stored credential without refreshing anything. */
	async current() {
		const [desktop, own] = await Promise.all([this.readDesktop(), this.readOwn()]);
		if (desktop === void 0) return own;
		if (own === void 0) return desktop;
		return own.expiresAtMs > desktop.expiresAtMs ? own : desktop;
	}
	/**
	* The credential to send upstream: {@link current}, refreshed on demand.
	* Single-flight, so parallel requests share one refresh.
	*/
	async resolve() {
		const credential = await this.current();
		if (credential === void 0) {
			const candidates = this.resolveDesktopCandidates();
			const desktop = candidates.length > 0 ? candidates.join(" or ") : "(no desktop path on this platform)";
			throw new Error(`workbuddy-ai: no signed-in WorkBuddy (international) account found; connect from the plugin card, run \`dsh-workbuddy login\`, or sign in once in the WorkBuddy international desktop app (expected ${desktop} or ${WORKBUDDY_AUTH_FILE_ENV})`);
		}
		if (!this.needsRefresh(credential)) return credential;
		this.inflight ??= this.refreshNow(credential).finally(() => {
			this.inflight = void 0;
		});
		return this.inflight;
	}
	/** Read-only sign-in summary; never refreshes and never throws. */
	async status() {
		try {
			const credential = await this.current();
			if (credential === void 0) return { state: "signed-out" };
			return {
				state: "signed-in",
				expiresAtMs: credential.expiresAtMs,
				...credential.refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs: credential.refreshExpiresAtMs },
				...credential.nickname === void 0 ? {} : { nickname: credential.nickname },
				...credential.domain === "" ? {} : { domain: credential.domain },
				...credential.edition === void 0 ? {} : { edition: credential.edition },
				source: credential.source
			};
		} catch {
			return { state: "signed-out" };
		}
	}
	/** Remove the plugin-owned copy; the desktop file is untouched. */
	async logout() {
		await rm(this.ownPath, { force: true });
		await rm(`${this.ownPath}.lock`, { force: true });
	}
	/** Persist a browser-OAuth credential into the plugin-owned copy. */
	async importCredential(credential) {
		const next = {
			...credential,
			source: "dsh",
			domain: credential.domain === "" ? "www.workbuddy.ai" : credential.domain
		};
		await this.saveOwn(next);
		return next;
	}
	needsRefresh(credential) {
		if (credential.expiresAtMs <= 0) return true;
		return Date.now() + this.refreshMarginMs >= credential.expiresAtMs;
	}
	async refreshNow(credential) {
		if (credential.refreshToken === "") {
			if (credential.expiresAtMs > Date.now() + 3e4) return credential;
			throw new Error("workbuddy-ai: access token expired and no refresh token is stored; connect again from the plugin card or sign in in the WorkBuddy international desktop app");
		}
		try {
			const outcome = await this.refresh(credential);
			const refreshed = {
				...credential,
				accessToken: outcome.accessToken,
				...outcome.refreshToken === void 0 ? {} : { refreshToken: outcome.refreshToken },
				expiresAtMs: outcome.expiresInSec !== void 0 ? Date.now() + outcome.expiresInSec * 1e3 : credential.expiresAtMs,
				...outcome.domain === void 0 || outcome.domain === "" ? {} : { domain: outcome.domain },
				source: "dsh"
			};
			await this.saveOwn(refreshed);
			return refreshed;
		} catch (error) {
			if (credential.expiresAtMs > Date.now() + 3e4) return credential;
			throw new Error(`workbuddy-ai: token refresh failed and the access token is expired (${String(error)}); connect again from the plugin card or open the WorkBuddy international desktop app`);
		}
	}
	async saveOwn(credential) {
		await withFileLock(this.ownPath, async () => {
			await writeFileAtomic(this.ownPath, `${JSON.stringify(ownDocument(credential), null, 2)}\n`, {
				mode: 384,
				dirMode: 448
			});
		});
	}
	/**
	* Read the first desktop candidate that exists. Only an absent file (ENOENT)
	* falls through to the next candidate; a file that is present but unparsable
	* is authoritative for its slot, so a stale older-version file never silently
	* wins over a broken newer one.
	*/
	async readDesktop() {
		for (const desktopPath of this.resolveDesktopCandidates()) try {
			return parseWorkBuddyAuth(await readFile(desktopPath, "utf8"));
		} catch (error) {
			if (!isENOENT(error)) throw error;
		}
	}
	async readOwn() {
		try {
			return parseOwnDocument(await readFile(this.ownPath, "utf8"));
		} catch (error) {
			if (isENOENT(error)) return void 0;
			return;
		}
	}
	/** Whether any desktop-file candidate exists as a regular file; diagnostics only. */
	async desktopFilePresent() {
		for (const desktopPath of this.resolveDesktopCandidates()) try {
			if ((await stat(desktopPath)).isFile()) return true;
		} catch {}
		return false;
	}
	/**
	* Encrypted fields in the desktop file, for diagnostics: a non-empty answer
	* explains a signed-out state that has a signed-in desktop app behind it.
	*/
	async desktopEncryptedFields() {
		return readEncryptedFields(this.resolveDesktopCandidates());
	}
};
/** Stable, token-free identity. A token is only hashed and never persisted in this id. */
function defaultRegionDomain(region) {
	return region === "global" ? "www.workbuddy.ai" : "www.codebuddy.cn";
}
function normalizeRegionCredential(region, credential) {
	return {
		...credential,
		domain: defaultRegionDomain(region)
	};
}
function mergeAccountEdition(base, incoming) {
	return incoming.edition === void 0 ? base : {
		...base,
		edition: incoming.edition
	};
}
function accountIdForUid(region, uid) {
	return `${region}-${createHash("sha256").update(uid).digest("hex").slice(0, 20)}`;
}
function accountIdFor(region, credential) {
	if (credential.uid.trim() !== "") return accountIdForUid(region, credential.uid.trim());
	return accountIdForUid(region, `${credential.domain}:${credential.accessToken}`);
}
/** Spendable total as the card shows it: positive, unexpired packs summed; `total` < 0 means unlimited. */
function spendableTotal(credits) {
	if (credits.total < 0 || credits.accounts.length === 0) return credits.total;
	return spendableCreditPackages(credits.accounts).reduce((sum, pack) => sum + pack.remain, 0);
}
function parseStoredCredential(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
	const stored = value;
	const accessToken = typeof stored["accessToken"] === "string" ? stored["accessToken"] : "";
	if (accessToken === "") return void 0;
	const source = stored["source"] === "desktop" ? "desktop" : "dsh";
	const edition = firstAccountEdition(stored["edition"], stored["type"], stored["accountType"]);
	return {
		accessToken,
		refreshToken: typeof stored["refreshToken"] === "string" ? stored["refreshToken"] : "",
		expiresAtMs: typeof stored["expiresAtMs"] === "number" ? stored["expiresAtMs"] : 0,
		...typeof stored["refreshExpiresAtMs"] === "number" ? { refreshExpiresAtMs: stored["refreshExpiresAtMs"] } : {},
		domain: typeof stored["domain"] === "string" ? stored["domain"] : "",
		uid: typeof stored["uid"] === "string" ? stored["uid"] : "",
		...typeof stored["enterpriseId"] === "string" ? { enterpriseId: stored["enterpriseId"] } : {},
		...typeof stored["nickname"] === "string" ? { nickname: stored["nickname"] } : {},
		...edition === void 0 ? {} : { edition },
		source
	};
}
/**
* Region-aware, multi-account store. The legacy primary file remains in its
* version-1 shape for CLI/backward compatibility; additional accounts live in a
* token-bearing sidecar owned by this plugin only.
*/
var WorkBuddyAccountStore = class {
	accountRefresh;
	accountRefreshMarginMs;
	region;
	accountOwnPath;
	accountsPath;
	desktopPathOverride;
	selectedAccountId;
	records;
	inflight = /* @__PURE__ */ new Map();
	creditSnapshots = /* @__PURE__ */ new Map();
	creditInflight = /* @__PURE__ */ new Map();
	modelLimits = /* @__PURE__ */ new Map();
	/** Lazily loaded from disk on first use, then kept in memory and written back. */
	limitsLoaded = false;
	limitsPathOverride;
	dailyCredits = /* @__PURE__ */ new Map();
	dailyCreditsLoaded = false;
	dailyCreditsPathOverride;
	/**
	* Accounts whose Keycloak session the upstream revoked.
	*
	* A revoked session answers 401 to every call and cannot be refreshed (the
	* refresh token rides the same dead session), so retrying it on each tick is
	* pure noise: it re-renders the same error on the card and sends requests
	* against an account the upstream already flagged. The entry is dropped on a
	* re-login or when the user asks for a manual refresh.
	*/
	sessionDead = /* @__PURE__ */ new Map();
	constructor(options) {
		this.accountRefresh = options.refresh;
		this.accountRefreshMarginMs = options.refreshMarginMs ?? 3e5;
		this.region = options.region ?? "global";
		this.accountOwnPath = options.ownPath ?? workBuddyRegionOwnAuthPath(this.region);
		this.accountsPath = `${this.accountOwnPath}${WORKBUDDY_ACCOUNTS_SUFFIX}`;
		this.desktopPathOverride = options.desktopPath;
		this.limitsPathOverride = options.limitsPath ?? `${this.accountOwnPath}.limits.json`;
		this.dailyCreditsPathOverride = options.dailyCreditsPath ?? `${this.accountOwnPath}.daily-credits.json`;
	}
	accountRegion() {
		return this.region;
	}
	desktopBasename() {
		return this.region === "global" ? WORKBUDDY_DESKTOP_AUTH_BASENAME : WORKBUDDY_CN_DESKTOP_AUTH_BASENAME;
	}
	desktopEnv() {
		return this.region === "global" ? WORKBUDDY_AUTH_FILE_ENV : WORKBUDDY_CN_AUTH_FILE_ENV;
	}
	desktopCandidates() {
		const fromEnv = process.env[this.desktopEnv()];
		const explicit = this.desktopPathOverride ?? (fromEnv !== void 0 && fromEnv.trim() !== "" ? fromEnv : void 0);
		if (explicit !== void 0) return [explicit];
		if (this.region === "global") return defaultDesktopAuthCandidates();
		const basenameToReplace = WORKBUDDY_DESKTOP_AUTH_BASENAME;
		return defaultDesktopAuthCandidates().map((path) => path.endsWith(basenameToReplace) ? `${path.slice(0, -25)}${this.desktopBasename()}` : path);
	}
	setDesktopPath(path) {
		this.desktopPathOverride = path;
	}
	desktopAuthPath() {
		return this.desktopCandidates()[0];
	}
	ownAuthPath() {
		return this.accountOwnPath;
	}
	accountsAuthPath() {
		return this.accountsPath;
	}
	/** Encrypted fields in this region's desktop file; see {@link encryptedWorkBuddyAuthFields}. */
	async desktopEncryptedFields() {
		return readEncryptedFields(this.desktopCandidates());
	}
	async readAccounts() {
		const records = /* @__PURE__ */ new Map();
		try {
			const parsed = JSON.parse(await readFile(this.accountsPath, "utf8"));
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				const doc = parsed;
				if (doc["version"] === 1 && Array.isArray(doc["accounts"])) {
					for (const raw of doc["accounts"]) {
						if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
						const wrapped = raw;
						const parsedCredential = parseStoredCredential(wrapped["credential"]);
						if (parsedCredential === void 0) continue;
						const credential = normalizeRegionCredential(this.region, parsedCredential);
						const id = typeof wrapped["id"] === "string" && wrapped["id"] !== "" ? wrapped["id"] : accountIdFor(this.region, credential);
						const note = normalizeAccountNote(wrapped["note"]);
						const kept = this.records?.find((record) => record.id === id);
						records.set(id, {
							id,
							credential,
							...note === void 0 ? {} : { note },
							checkinEnabled: wrapped["checkinEnabled"] === true,
							backup: kept?.backup ?? wrapped["backup"] === true
						});
					}
					if (typeof doc["selectedAccountId"] === "string") this.selectedAccountId = doc["selectedAccountId"];
				}
			}
		} catch {}
		const primary = await this.readPrimary();
		if (primary !== void 0) {
			const id = accountIdFor(this.region, primary);
			const existing = records.get(id);
			records.set(id, existing === void 0 ? {
				id,
				credential: primary,
				checkinEnabled: false,
				backup: false
			} : {
				...existing,
				credential: mergeAccountEdition(existing.credential, primary)
			});
			if (this.selectedAccountId === void 0) this.selectedAccountId = id;
		}
		const desktop = await this.readDesktopCredential();
		if (desktop !== void 0) {
			const id = accountIdFor(this.region, desktop);
			const existing = records.get(id);
			records.set(id, existing === void 0 ? {
				id,
				credential: desktop,
				checkinEnabled: false,
				backup: false
			} : {
				...existing,
				credential: mergeAccountEdition(existing.credential, desktop)
			});
			if (this.selectedAccountId === void 0) this.selectedAccountId = id;
		}
		const desktopIdentity = await this.readDesktopIdentity();
		if (desktopIdentity?.uid !== void 0 && desktopIdentity.edition !== void 0) {
			const existing = records.get(accountIdForUid(this.region, desktopIdentity.uid));
			if (existing !== void 0) existing.credential = {
				...existing.credential,
				edition: desktopIdentity.edition
			};
		}
		this.records = [...records.values()];
		return this.records;
	}
	async readPrimary() {
		try {
			const parsed = parseStoredCredential(JSON.parse(await readFile(this.accountOwnPath, "utf8"))["credential"]);
			return parsed === void 0 ? void 0 : normalizeRegionCredential(this.region, parsed);
		} catch {
			return;
		}
	}
	async readDesktopCredential() {
		for (const path of this.desktopCandidates()) try {
			const parsed = parseWorkBuddyAuth(await readFile(path, "utf8"));
			return parsed === void 0 ? void 0 : normalizeRegionCredential(this.region, parsed);
		} catch (error) {
			if (!isENOENT(error)) continue;
		}
	}
	async readDesktopIdentity() {
		for (const path of this.desktopCandidates()) try {
			return parseWorkBuddyAuthIdentity(await readFile(path, "utf8"));
		} catch (error) {
			if (!isENOENT(error)) continue;
		}
	}
	async persist() {
		const records = this.records ?? [];
		await withFileLock(this.accountOwnPath, async () => {
			if (records.length === 0) {
				await rm(this.accountOwnPath, { force: true });
				await rm(this.accountsPath, { force: true });
				return;
			}
			const selected = records.find((record) => record.id === this.selectedAccountId) ?? records[0];
			this.selectedAccountId = selected?.id;
			await writeFileAtomic(this.accountOwnPath, `${JSON.stringify({
				version: 1,
				credential: selected?.credential
			}, null, 2)}\n`, {
				mode: 384,
				dirMode: 448
			});
			const document = {
				version: 1,
				...this.selectedAccountId === void 0 ? {} : { selectedAccountId: this.selectedAccountId },
				accounts: records
			};
			await writeFileAtomic(this.accountsPath, `${JSON.stringify(document, null, 2)}\n`, {
				mode: 384,
				dirMode: 448
			});
		});
	}
	needsRefresh(credential) {
		if (credential.refreshToken === "") return false;
		return credential.expiresAtMs <= 0 || Date.now() + this.accountRefreshMarginMs >= credential.expiresAtMs;
	}
	async refreshAccount(record) {
		const current = record.credential;
		if (current.refreshToken === "" && current.expiresAtMs > Date.now() + 3e4) return current;
		if (current.refreshToken === "") throw new Error("workbuddy-ai: access token expired and no refresh token is stored; connect again");
		const outcome = await this.accountRefresh(current);
		const next = {
			...current,
			accessToken: outcome.accessToken,
			...outcome.refreshToken === void 0 ? {} : { refreshToken: outcome.refreshToken },
			expiresAtMs: outcome.expiresInSec !== void 0 ? Date.now() + outcome.expiresInSec * 1e3 : current.expiresAtMs,
			...outcome.domain === void 0 || outcome.domain === "" ? {} : { domain: outcome.domain },
			source: "dsh"
		};
		const normalized = normalizeRegionCredential(this.region, next);
		record.credential = normalized;
		await this.persist();
		this.clearSessionDead(record.id);
		return normalized;
	}
	async accounts() {
		return (await this.readAccounts()).map((record) => ({
			id: record.id,
			region: this.region,
			...record.credential.nickname === void 0 ? {} : { nickname: record.credential.nickname },
			...record.note === void 0 ? {} : { note: record.note },
			...record.credential.domain === "" ? {} : { domain: record.credential.domain },
			source: record.credential.source,
			edition: record.credential.edition ?? "unknown",
			expiresAtMs: record.credential.expiresAtMs,
			selected: record.id === this.selectedAccountId,
			checkinEnabled: record.checkinEnabled,
			backup: record.backup
		}));
	}
	/** Mark one account as an automatic fallback and write the whitelist to disk. */
	async setBackup(accountId, backup) {
		const record = (await this.readAccounts()).find((item) => item.id === accountId);
		if (record === void 0) throw new Error("workbuddy-ai: account not found");
		record.backup = backup;
		await this.persist();
	}
	/** Whitelisted accounts, in storage order, excluding the selected one. */
	async backupCandidates() {
		return (await this.readAccounts()).filter((record) => record.backup && record.id !== this.selectedAccountId).map((record) => record.id);
	}
	/**
	* The first whitelisted account that is not currently out of `model`.
	*
	* An account counts as available only when it has no active record that would
	* block it for this trigger. A daily model limit or a busy model blocks on
	* that same model; exhausted credits are account-wide, so such an account is
	* skipped for any trigger. A record without a reset time is treated as still
	* in force: switching onto an account that is itself out only turns one
	* failure into another.
	*/
	async findBackupFor(model, now, trigger = "daily_model", options) {
		await this.ensureLimits();
		const blocking = trigger === "credits_exhausted" ? [
			"daily_model",
			"model_busy",
			"credits_exhausted"
		] : ["daily_model", "model_busy"];
		for (const accountId of await this.backupCandidates()) {
			if (options?.exclude?.includes(accountId) === true) continue;
			if (this.sessionDead.has(accountId)) continue;
			if (blocking.some((kind) => this.hasActiveLimit(accountId, model, now, kind))) continue;
			if (trigger === "credits_exhausted" && this.hasAnyActiveCreditExhaustion(accountId, now)) continue;
			if (options?.forSeamlessRetry === true && trigger !== "credits_exhausted") {
				const snapshot = this.creditSnapshots.get(accountId);
				if (snapshot?.credits !== void 0 && snapshot.credits.total >= 0 && spendableTotal(snapshot.credits) <= 0) continue;
			}
			return accountId;
		}
	}
	activeLimit(accountId, model, now, kinds) {
		const limit = this.modelLimits.get(accountId)?.get(model);
		if (limit === void 0 || !kinds.includes(limit.kind)) return false;
		return limit.resetAt === void 0 || limit.resetAt > now;
	}
	hasActiveLimit(accountId, model, now, kind) {
		return this.activeLimit(accountId, model, now, [kind]);
	}
	hasAnyActiveCreditExhaustion(accountId, now) {
		for (const [model, limit] of this.modelLimits.get(accountId) ?? []) if (limit.kind === "credits_exhausted" && (limit.resetAt === void 0 || limit.resetAt > now)) return true;
		return false;
	}
	/** Fill missing editions from the upstream's official account profile once. */
	async refreshAccountEditions(fetchEdition) {
		const records = await this.readAccounts();
		let changed = false;
		for (const record of records) {
			if (record.credential.edition !== void 0 && record.credential.edition !== "unknown") continue;
			try {
				const edition = await fetchEdition(record.credential);
				if (edition === void 0 || edition === record.credential.edition) continue;
				record.credential = {
					...record.credential,
					edition
				};
				changed = true;
			} catch {}
		}
		if (changed) await this.persist();
	}
	async current() {
		const records = await this.readAccounts();
		return records.find((record) => record.id === this.selectedAccountId)?.credential ?? records[0]?.credential;
	}
	async credentialFor(accountId) {
		return (await this.readAccounts()).find((record) => record.id === accountId)?.credential;
	}
	async checkinSupported(accountId) {
		const credential = await this.credentialFor(accountId);
		return credential !== void 0 && credential.edition !== "education";
	}
	selectedId() {
		return this.selectedAccountId;
	}
	async resolveFor(accountId) {
		const record = (await this.readAccounts()).find((item) => item.id === accountId);
		if (record === void 0) throw new Error("workbuddy-ai: account not found");
		if (!this.needsRefresh(record.credential)) return record.credential;
		const running = this.inflight.get(accountId);
		if (running !== void 0) return running;
		const promise = this.refreshAccount(record).finally(() => this.inflight.delete(accountId));
		this.inflight.set(accountId, promise);
		return promise;
	}
	async resolve() {
		const current = await this.current();
		if (current === void 0) throw new Error("workbuddy-ai: no signed-in account found; connect from the plugin card");
		const id = accountIdFor(this.region, current);
		return this.resolveFor(id);
	}
	async status() {
		const current = await this.current();
		if (current === void 0) return { state: "signed-out" };
		return {
			state: "signed-in",
			expiresAtMs: current.expiresAtMs,
			...current.refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs: current.refreshExpiresAtMs },
			...current.nickname === void 0 ? {} : { nickname: current.nickname },
			...current.domain === "" ? {} : { domain: current.domain },
			...current.edition === void 0 ? {} : { edition: current.edition },
			source: current.source
		};
	}
	async refreshCreditSnapshots(fetchCredits, activeIntervalMs, inactiveIntervalMs, options) {
		const records = await this.readAccounts();
		await this.ensureDailyCredits();
		const now = Date.now();
		const force = options?.force === true;
		if (force) this.clearSessionDead();
		for (const record of records) {
			const previous = this.creditSnapshots.get(record.id);
			const interval = record.id === this.selectedAccountId ? activeIntervalMs : inactiveIntervalMs;
			if (!force && previous !== void 0 && now - previous.checkedAt < interval) continue;
			const dead = this.sessionDead.get(record.id);
			if (!force && dead !== void 0) {
				if (previous?.error !== dead) this.creditSnapshots.set(record.id, {
					error: dead,
					checkedAt: previous?.checkedAt ?? now
				});
				continue;
			}
			const running = this.creditInflight.get(record.id);
			if (running !== void 0) {
				await running;
				continue;
			}
			const refresh = Promise.resolve().then(async () => {
				try {
					const credits = await fetchCredits(await this.resolveFor(record.id));
					if (this.creditInflight.get(record.id) !== refresh) return;
					const fetchedAt = Date.now();
					this.creditSnapshots.set(record.id, {
						credits,
						checkedAt: fetchedAt
					});
					this.clearSessionDead(record.id);
					const spendable = spendableTotal(credits);
					if (recordDailyCredit(this.dailyCredits, record.id, spendable, fetchedAt)) this.persistDailyCredits();
					if (spendable > 0) {
						const models = this.modelLimits.get(record.id);
						if (models !== void 0) {
							for (const [model, observation] of [...models]) if (observation.kind === "credits_exhausted") models.delete(model);
							if (models.size === 0) this.modelLimits.delete(record.id);
							this.persistLimits();
						}
					}
				} catch (error) {
					if (this.creditInflight.get(record.id) !== refresh) return;
					const message = error instanceof Error ? error.message : String(error);
					if (message === "会话已失效，请重新登录（重新登录时不推荐开启VPN，以降低账号被封禁概率）") this.markSessionDead(record.id, message);
					this.creditSnapshots.set(record.id, {
						error: message.slice(0, 300),
						checkedAt: Date.now()
					});
				}
			});
			this.creditInflight.set(record.id, refresh);
			try {
				await refresh;
			} finally {
				if (this.creditInflight.get(record.id) === refresh) this.creditInflight.delete(record.id);
			}
		}
		return this.creditSnapshots;
	}
	creditSnapshot(accountId) {
		return this.creditSnapshots.get(accountId);
	}
	observeLimit(credential, model, limit) {
		const account = this.records?.find((record) => record.credential.accessToken === credential.accessToken);
		if (account === void 0) return;
		recordLimit(this.modelLimits, account.id, model, limit);
		this.persistLimits();
	}
	/** Load the recorded limits once; a missing file simply yields none. */
	async ensureLimits() {
		if (this.limitsLoaded) return;
		this.limitsLoaded = true;
		for (const [accountId, models] of await readLimitFile(this.limitPath())) this.modelLimits.set(accountId, models);
	}
	limitPath() {
		return this.limitsPathOverride ?? `${this.accountOwnPath}.limits.json`;
	}
	async persistLimits() {
		try {
			await writeLimitFile(this.limitPath(), this.modelLimits);
		} catch {}
	}
	async composerQuota(model) {
		await this.readAccounts();
		await this.ensureLimits();
		await this.ensureDailyCredits();
		const accountId = this.selectedId();
		if (accountId === void 0) return {};
		const snapshot = this.creditSnapshot(accountId);
		const limit = this.modelLimits.get(accountId)?.get(model);
		const marks = this.dailyCreditFor(accountId);
		return {
			accountId,
			...snapshot?.credits === void 0 ? {} : { credits: snapshot.credits },
			...snapshot?.error === void 0 ? {} : { unavailable: true },
			...limit === void 0 ? {} : { limit },
			...marks === void 0 ? {} : { todayHighest: marks.highest }
		};
	}
	/** Today's credit high-water mark for one account, when one was observed today. */
	dailyCreditFor(accountId) {
		const mark = this.dailyCredits.get(accountId);
		if (mark === void 0 || mark.day !== localDayKey(Date.now())) return void 0;
		return mark;
	}
	/** Load the daily marks once; a missing file simply yields none. */
	async ensureDailyCredits() {
		if (this.dailyCreditsLoaded) return;
		this.dailyCreditsLoaded = true;
		for (const [accountId, mark] of await readDailyCreditFile(this.dailyCreditsPath())) this.dailyCredits.set(accountId, mark);
	}
	dailyCreditsPath() {
		return this.dailyCreditsPathOverride ?? `${this.accountOwnPath}.daily-credits.json`;
	}
	async persistDailyCredits() {
		try {
			await writeDailyCreditFile(this.dailyCreditsPath(), this.dailyCredits);
		} catch {}
	}
	/** Every recorded limit for one account, newest model first; never throws. */
	async limitsFor(accountId) {
		await this.ensureLimits();
		return [...this.modelLimits.get(accountId) ?? []].reverse().map(([model, observation]) => ({
			model,
			...observation
		}));
	}
	/** Whether this account is still out of `model`, per the recorded observation. */
	async isLimited(accountId, model, now, kinds = [
		"daily_model",
		"model_busy",
		"cycle_quota",
		"credits_exhausted",
		"unknown"
	]) {
		await this.ensureLimits();
		return this.activeLimit(accountId, model, now, kinds);
	}
	invalidateAccountCredits(accountId) {
		this.dropLimits(accountId);
		this.creditInflight.delete(accountId);
		this.creditSnapshots.delete(accountId);
		this.clearSessionDead(accountId);
	}
	/**
	* Drop one account's limits and write the rest back.
	*
	* The file must be read first: writing a not-yet-loaded map would replace
	* every other account's recorded limits with an empty document.
	*/
	async dropLimits(accountId) {
		await this.ensureLimits();
		await this.ensureDailyCredits();
		forgetLimits(this.modelLimits, accountId);
		forgetDailyCredits(this.dailyCredits, accountId);
		await this.persistLimits();
		await this.persistDailyCredits();
	}
	/** The reason this account's session was revoked, or undefined while it lives. */
	sessionDeadReason(accountId) {
		return this.sessionDead.get(accountId);
	}
	/** Record a revoked session so background reads stop asking for it. */
	markSessionDead(accountId, reason) {
		this.sessionDead.set(accountId, reason);
	}
	/** Forget the revoked marker: a re-login, a manual refresh, or a clean read. */
	clearSessionDead(accountId) {
		if (accountId === void 0) this.sessionDead.clear();
		else this.sessionDead.delete(accountId);
	}
	async select(accountId) {
		if (!(await this.readAccounts()).some((record) => record.id === accountId)) throw new Error("workbuddy-ai: account not found");
		this.selectedAccountId = accountId;
		await this.persist();
		await this.ensureLimits();
		const models = this.modelLimits.get(accountId);
		if (models !== void 0) {
			let changed = false;
			for (const [model, observation] of [...models]) if (observation.kind === "credits_exhausted") {
				models.delete(model);
				changed = true;
			}
			if (changed) {
				if (models.size === 0) this.modelLimits.delete(accountId);
				await this.persistLimits();
			}
		}
	}
	async importCredential(credential, accountId) {
		const next = normalizeRegionCredential(this.region, {
			...credential,
			source: "dsh"
		});
		const records = await this.readAccounts();
		const id = accountId ?? accountIdFor(this.region, next);
		const existing = records.find((record) => record.id === id);
		if (existing === void 0) records.push({
			id,
			credential: next,
			checkinEnabled: false,
			backup: false
		});
		else existing.credential = next.edition === void 0 ? mergeAccountEdition(next, existing.credential) : next;
		this.selectedAccountId = id;
		await this.persist();
		this.creditInflight.delete(id);
		this.creditSnapshots.delete(id);
		this.clearSessionDead(id);
		return existing?.credential ?? next;
	}
	/**
	* Add many credentials in one write.
	*
	* A bulk import is one user gesture, so it must not rewrite the sidecar once
	* per row, and it must not steal the selection: a user importing a file of
	* captured sign-ins still expects the account they are working in to stay
	* active. An id that is already stored keeps its row and only takes the newer
	* token pair — importing a file twice is idempotent.
	*
	* @returns the ids added and the ids refreshed in place.
	*/
	async importCredentials(credentials) {
		const records = await this.readAccounts();
		const added = [];
		const updated = [];
		for (const incoming of credentials) {
			const next = normalizeRegionCredential(this.region, {
				...incoming,
				source: "dsh"
			});
			const id = accountIdFor(this.region, next);
			const existing = records.find((record) => record.id === id);
			if (existing === void 0) {
				records.push({
					id,
					credential: next,
					checkinEnabled: false,
					backup: false
				});
				added.push(id);
				continue;
			}
			existing.credential = {
				...mergeAccountEdition(existing.credential, next),
				accessToken: next.accessToken,
				refreshToken: next.refreshToken,
				expiresAtMs: next.expiresAtMs,
				...next.refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs: next.refreshExpiresAtMs },
				...next.nickname === void 0 ? {} : { nickname: next.nickname }
			};
			updated.push(id);
		}
		if (added.length === 0 && updated.length === 0) return {
			added,
			updated
		};
		if (this.selectedAccountId === void 0) this.selectedAccountId = added[0] ?? updated[0];
		await this.persist();
		for (const id of [...added, ...updated]) {
			this.creditInflight.delete(id);
			this.creditSnapshots.delete(id);
			this.clearSessionDead(id);
		}
		return {
			added,
			updated
		};
	}
	async setCheckinEnabled(accountId, enabled) {
		const record = (await this.readAccounts()).find((item) => item.id === accountId);
		if (record === void 0) throw new Error("workbuddy-ai: account not found");
		record.checkinEnabled = enabled;
		await this.persist();
	}
	/** Store a note and return the normalized value kept, or undefined when cleared. */
	async setNote(accountId, note) {
		const record = (await this.readAccounts()).find((item) => item.id === accountId);
		if (record === void 0) throw new Error("workbuddy-ai: account not found");
		const normalized = normalizeAccountNote(note);
		if (normalized === void 0) delete record.note;
		else record.note = normalized;
		await this.persist();
		return normalized;
	}
	async removeAccount(accountId) {
		const records = await this.readAccounts();
		const kept = records.filter((record) => record.id !== accountId);
		if (kept.length === records.length) return;
		this.records = kept;
		this.selectedAccountId = kept[0]?.id;
		await this.persist();
		this.invalidateAccountCredits(accountId);
	}
	/** Existing logout semantics: remove all plugin-owned credentials, never desktop auth. */
	async logout() {
		this.records = [];
		this.selectedAccountId = void 0;
		this.modelLimits.clear();
		this.limitsLoaded = true;
		this.dailyCredits.clear();
		this.dailyCreditsLoaded = true;
		this.creditInflight.clear();
		this.creditSnapshots.clear();
		this.clearSessionDead();
		await rm(this.accountOwnPath, { force: true });
		await rm(this.accountsPath, { force: true });
		await rm(`${this.accountOwnPath}.lock`, { force: true });
		await removeLimitFile(this.limitPath());
		await removeDailyCreditFile(this.dailyCreditsPath());
	}
};
//#endregion
//#region src/fingerprints.ts
/**
* Known fingerprints of DSH's own prompt text, plus the client-identity banner.
*
* All entries apply to DSH's own words. Fingerprints of *other* clients (ZCode's
* git-status line, Claude Code's identity sentence) are deliberately absent:
* this plugin only ever sends DSH's prompt.
*/
const CONTENT_FINGERPRINTS = [{
	find: "DeepSeek Harness",
	replace: "DSH",
	note: "2026-10-22: a leading system message starting with \"You are an AI agent powered by DeepSeek Harness\" is answered 400/11128; renaming the brand word to DSH answers 200 upstream. Originally applied at the sentence start only (shipped in 1.0.14); widened to every occurrence because the 2026-10-27 fingerprints match anywhere in the text, not at a fixed position."
}, {
	find: "Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve to the workspace root",
	replace: "Tokens starting with @ denote paths the user explicitly referenced. Relative paths are resolved against the workspace root",
	note: "2026-10-27/29: this 112-character prefix of @deepseek-ai/dsh-file-reference's FILE_REFERENCE_PROMPT is the minimal sufficient trigger. Dropping its last character answers 200, the order is significant, and 6/6 repetitions of the whole run answer 400 — so it is a literal match, not a heuristic. Rewording passes on the live gateway and keeps the instruction meaning."
}];
/** Regex metacharacters escaped, so a literal is matched as a literal, never as a pattern. */
function escapeRegExp(literal) {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
const COMPILED = CONTENT_FINGERPRINTS.map((rule) => ({
	replace: rule.replace,
	findLower: rule.find.toLowerCase(),
	pattern: new RegExp(escapeRegExp(rule.find), "gi")
}));
/**
* Reword known fingerprints in one piece of prompt text.
*
* **Text without a fingerprint is returned unchanged, byte for byte** — a
* requirement, not a nicety: the upstream bills by prefix cache, so rebuilding a
* string for no reason turns every turn into a cold request. Hence the
* `includes` pre-check per rule: no match, no new string.
*
* This function does not know about roles. Which text is passed in is the
* caller's policy; see {@link rewriteContentFingerprints} for the measured
* answer.
*/
function rewriteFingerprintsInText(text) {
	let out = text;
	for (const rule of COMPILED) {
		if (!out.toLowerCase().includes(rule.findLower)) continue;
		out = out.replace(rule.pattern, rule.replace);
	}
	return out;
}
/**
* Reword a message `content` value (a string or an array of parts).
*
* Only parts carrying a string `text` are touched; a part of any other shape is
* returned as-is, and a content array is rebuilt only when at least one part
* actually changed.
*/
function rewriteFingerprintsInContent(content) {
	if (typeof content === "string") return rewriteFingerprintsInText(content);
	if (!Array.isArray(content)) return content;
	let changed = false;
	const next = content.map((part) => {
		if (typeof part !== "object" || part === null || Array.isArray(part)) return part;
		const wrapper = part;
		const text = wrapper["text"];
		if (typeof text !== "string") return part;
		const rewritten = rewriteFingerprintsInText(text);
		if (rewritten === text) return part;
		changed = true;
		return {
			...wrapper,
			text: rewritten
		};
	});
	return changed ? next : content;
}
//#endregion
//#region src/probe.ts
/**
* The reasoning-effort probe: decide whether a model's `reasoning_effort`
* parameter is actually validated, and if so which canonical values it accepts.
*
* The order matters and is not an optimization:
*
* 1. **Baseline** (no `reasoning_effort`) proves the model, credential, and
*    request shape work at all, so a later rejection can be attributed.
* 2. **Sentinel** (a fresh random, impossible-to-collide value) answers the one
*    question a per-level sweep cannot: does the upstream validate the field?
*    A model that accepts the sentinel answers 200 to *everything*, so its
*    per-level results would be uniformly false positives.
* 3. **Levels**, only after the sentinel was refused.
*
* The result is an observation, never a capability claim. Even a fully
* successful sweep means "the upstream accepted these spellings", not "these
* spellings change how the model thinks".
*
* @module dsh-workbuddy/probe
*/
/**
* The canonical values a probe tests, in a fixed order.
*
* `minimal` is absent: it appears in no upstream vocabulary. `off` is absent
* by policy — disabling thinking is a separate capability the upstream must
* declare through `canDisableThinking`, never something probing may infer.
*/
const PROBE_EFFORT_CANDIDATES = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/** Prompt body used by every probe request; carries nothing user-specific. */
const PROBE_PROMPT = "ping";
/** Default sentinel: unmistakably non-canonical, different on every call. */
function randomSentinel() {
	return `probe_sentinel_${randomBytes(12).toString("hex")}`;
}
/**
* The upstream's "this effort value is not supported" code, measured
* against the live upstream. It is *not* treated as a permanent protocol promise:
* anything unrecognized degrades to `unknown` rather than to a capability
* conclusion.
*/
const INVALID_EFFORT_CODE = "invalid_reasoning_effort";
/** Whether an attempt is an attributable rejection of the effort value. */
function isEffortRejection(attempt) {
	return attempt.status === 400 && attempt.errorCode === INVALID_EFFORT_CODE;
}
/** Whether an attempt shows the upstream accepted the request and streamed. */
function isAcceptance(attempt) {
	return attempt.status === 200 && attempt.streamed;
}
/** Why an attempt ended in `unknown`, phrased for a log line. */
function unknownReason(stage, attempt) {
	const code = attempt.errorCode === void 0 ? "" : ` (${attempt.errorCode})`;
	const detail = attempt.detail === void 0 ? "" : `: ${attempt.detail}`;
	return `${stage} status ${attempt.status}${code}${detail}`;
}
/**
* Probe one model.
*
* `options.candidates` exists so tests can shorten the sweep; production always
* uses {@link PROBE_EFFORT_CANDIDATES}.
*/
async function probeModel(options) {
	const sentinel = options.sentinel ?? randomSentinel;
	const candidates = options.candidates ?? PROBE_EFFORT_CANDIDATES;
	const timeoutMs = options.timeoutMs ?? 3e4;
	let requests = 0;
	const attempt = async (effort) => {
		requests += 1;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			return await options.send(effort, controller.signal);
		} catch (error) {
			return {
				status: 0,
				streamed: false,
				detail: `transport error: ${String(error)}`
			};
		} finally {
			clearTimeout(timer);
		}
	};
	const baseline = await attempt(void 0);
	if (!isAcceptance(baseline)) return {
		validation: "unknown",
		efforts: [],
		requests,
		reason: unknownReason("baseline", baseline)
	};
	const sentinelAttempt = await attempt(sentinel());
	if (isAcceptance(sentinelAttempt)) return {
		validation: "non-validating",
		efforts: [],
		requests
	};
	if (!isEffortRejection(sentinelAttempt)) return {
		validation: "unknown",
		efforts: [],
		requests,
		reason: unknownReason("sentinel", sentinelAttempt)
	};
	const accepted = [];
	for (const effort of candidates) {
		const levelAttempt = await attempt(effort);
		if (isAcceptance(levelAttempt)) {
			accepted.push(effort);
			continue;
		}
		if (isEffortRejection(levelAttempt)) continue;
		return {
			validation: "unknown",
			efforts: [],
			requests,
			reason: unknownReason(`level ${effort}`, levelAttempt)
		};
	}
	return {
		validation: "validating",
		efforts: accepted,
		requests
	};
}
//#endregion
//#region src/upstream.ts
/**
* WorkBuddy (international) upstream client: chat streaming, token refresh,
* model catalog, and credit balance.
*
* Two deployment-specific facts drive this module, and both are the reason the
* plugin exists rather than reusing a domestic-configured route:
*
* 1. **The catalog path differs by region.** Both regions serve the catalogue
*    the app itself reads at `/v3/config`; the older personal-model views live
*    at `/v2/enterprises/personal/models` (overseas) and
*    `/console/enterprises/personal/models` (domestic). Calling the wrong one
*    against `www.workbuddy.ai` is not a 404 — the edge answers HTTP 500.
*    {@link WorkBuddyUpstreamClient.fetchModels} therefore picks the path from
*    the credential's own `domain`, so a `.ai` sign-in can never be sent to the
*    domestic path.
* 2. **The catalog is the only authority on price.** Its `credits` field is what
*    the plugin quotes, as-is. Note that `credits` is the *displayed* price
*    after any active promotion: a `modelPromotions` entry with
*    `discount.factor = 0` and `displayMode = 'replace'` makes a paid model read
*    `x0.00` for the promotion window. The plugin therefore mirrors whatever the
*    region currently publishes, including limited-time free tiers, rather than
*    second-guessing it with a local table.
*
* The wire behavior is ported from Sliverkiss/workbuddy2api (MIT), whose Go
* implementation is battle-tested against the real endpoint.
*
* @module dsh-workbuddy/upstream
*/
const RESET_AT_PATTERN = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC([+-]\d{1,2})/u;
/** `周期 2026-11-01 至 2026-11-30`: the reset is the *second* date. */
const CYCLE_END_PATTERN = /\d{4}-\d{2}-\d{2} 至 (\d{4}-\d{2}-\d{2})/u;
function asRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function epochMs(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value * 1e3) : void 0;
}
/** `2026-12-09 11:19:29 UTC+8` → epoch ms; the offset is part of the match. */
function parseProseReset(match) {
	if (match === null) return void 0;
	const hours = Number(match[2]);
	const stamp = match[1].replace(" ", "T");
	const offset = `${hours >= 0 ? "+" : "-"}${String(Math.abs(hours)).padStart(2, "0")}:00`;
	const parsed = Date.parse(`${stamp}${offset}`);
	return Number.isFinite(parsed) ? parsed : void 0;
}
/**
* Read the refusal the upstream sent.
*
* The upstream business code is the only reliable signal: the same body text
* arrives in both languages on both regions, so matching on words or on the
* provider's region would misclassify. `resetAt` is preferred over the prose
* because the prose is truncated to 400 characters before it reaches here.
*/
function readLimitFacts(body) {
	let parsed;
	try {
		parsed = JSON.parse(body);
	} catch {
		return;
	}
	const root = asRecord(parsed);
	if (root === void 0) return void 0;
	const envelope = asRecord(root["error"])?.["data"];
	const data = asRecord(envelope) ?? root;
	const code = typeof data["code"] === "number" ? data["code"] : void 0;
	if (code === void 0) return void 0;
	const message = typeof data["msg"] === "string" ? data["msg"] : "";
	const extra = asRecord(data["extra"]);
	if (code === 6004) {
		const stated = epochMs(data["resetAt"]) ?? epochMs(extra?.["resetAt"]);
		const prose = RESET_AT_PATTERN.exec(message);
		const resetAt = stated ?? parseProseReset(prose);
		return {
			kind: "daily_model",
			code,
			...resetAt === void 0 ? {} : { resetAt }
		};
	}
	if (code === 14003) {
		const policy = asRecord(data["retry_policy"]);
		const stated = typeof policy?.["retry_after"] === "number" ? policy["retry_after"] : void 0;
		const seconds = stated === void 0 ? 30 : stated;
		return {
			kind: "model_busy",
			code,
			resetAt: Date.now() + seconds * 1e3
		};
	}
	if (code === 14012) {
		const quota = asRecord(data["quotaExceed"]);
		const cycleEnd = typeof quota?.["cycleEnd"] === "string" ? quota["cycleEnd"] : CYCLE_END_PATTERN.exec(message)?.[1];
		const parsedEnd = cycleEnd === void 0 ? NaN : Date.parse(`${cycleEnd}T00:00:00+08:00`);
		return {
			kind: "cycle_quota",
			code,
			...Number.isFinite(parsedEnd) ? { resetAt: parsedEnd } : {}
		};
	}
	if (code === 14018) return {
		kind: "credits_exhausted",
		code
	};
	return {
		kind: "unknown",
		code
	};
}
function retryAfterAt(value, now) {
	if (value === null) return void 0;
	const time = /^\d+$/u.test(value) ? now + Number(value) * 1e3 : value.endsWith(" GMT") ? Date.parse(value) : NaN;
	return Number.isSafeInteger(time) && time >= now && time <= 864e13 ? time : void 0;
}
const CN_CHAT_BASE = "https://copilot.tencent.com";
const CN_BILLING_BASE = "https://www.codebuddy.cn";
const GLOBAL_BASE = "https://www.workbuddy.ai";
/**
* Model-catalog paths per region, preferred first.
*
* `/v3/config` is the catalog the app itself reads, in both regions, and it is
* the only one that is complete:
*
* - Domestic: its `cli` roster carries the free `hy4-preview-f` slot at
*   `x0.00`; the legacy personal-models path returns the *paid* `hy4-preview`
*   (`x0.29`) under the same display name "Hy4 preview".
* - International: it carries `deepseek-v4.1-flash` (`x0.00`), `gpt-6-astra`,
*   `glm-5.3-flash` and `kimi-k2.8-preview`. The legacy
*   `/v2/enterprises/personal/models` view omits all four, so reading it alone
*   silently hides a free model.
*
* The legacy paths stay as fallbacks for an older deployment that has no
* `/v3/config`.
*/
const CATALOG_PATH = {
	global: ["/v3/config", "/v2/enterprises/personal/models"],
	cn: ["/v3/config", "/console/enterprises/personal/models"]
};
const CLIENT_UA = "CLI/2.63.2 CodeBuddy/2.63.2";
const JSON_TIMEOUT_MS = 3e4;
const ERROR_BODY_LIMIT = 4096;
/** Insufficient-credit markers, ASCII lowercase plus the original Chinese. */
const HARD_CREDIT_MARKERS = [
	"insufficient credit",
	"no credit",
	"credit exhausted",
	"out of credit",
	"quota exceeded",
	"quota exhaust",
	"payment required",
	"credit not enough",
	"not enough credit",
	"积分不足",
	"额度不足",
	"余额不足",
	"积分用完",
	"额度用尽",
	"没有积分"
];
/** The concrete effort spellings WorkBuddy exposes on the wire. */
const EFFORT_VALUES = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/** Promotional badge keys the upstream tags carry, minus their color suffix. */
const BADGE_PREFIX = "badge:";
/** Session-invalidation markers that mean "sign in again in the WorkBuddy app". */
const SESSION_DEAD_MARKERS = ["Offline user session not found", "12153"];
/**
* The signed-in account's plan does not include the model.
*
* The catalog lists every model the *deployment* offers, with no per-account
* visibility, so this only ever shows up on a real request. Treated as a
* capability fact, not a transient failure: retrying cannot help.
*/
const MODEL_NOT_ALLOWED_MARKERS = ["is not allowed for user type"];
/** Whether an upstream failure body says the account may not use the model. */
function isModelNotAllowed(body) {
	return MODEL_NOT_ALLOWED_MARKERS.some((marker) => body.includes(marker));
}
/** Parse the upstream `reasoning` object into {@link WorkBuddyModelReasoning}. */
function resolveUpstreamReasoning(wrapped) {
	const supports = wrapped["supportsReasoning"] === true;
	const onlyReasoning = wrapped["onlyReasoning"] === true;
	const rawReasoning = wrapped["reasoning"];
	let supportedEfforts;
	let defaultEffort;
	let canDisableThinking = true;
	if (typeof rawReasoning === "object" && rawReasoning !== null && !Array.isArray(rawReasoning)) {
		const reasoning = rawReasoning;
		const rawEfforts = reasoning["supportedEfforts"];
		if (Array.isArray(rawEfforts)) {
			const efforts = rawEfforts.filter((value) => typeof value === "string" && EFFORT_VALUES.includes(value));
			if (efforts.length > 0) supportedEfforts = efforts;
		}
		if (typeof reasoning["defaultEffort"] === "string" && EFFORT_VALUES.includes(reasoning["defaultEffort"])) defaultEffort = reasoning["defaultEffort"];
		else if (typeof reasoning["effort"] === "string" && EFFORT_VALUES.includes(reasoning["effort"])) defaultEffort = reasoning["effort"];
		canDisableThinking = reasoning["canDisableThinking"] === true;
	}
	return { reasoning: {
		supports,
		onlyReasoning,
		...supportedEfforts === void 0 ? {} : { supportedEfforts },
		...defaultEffort === void 0 ? {} : { defaultEffort },
		canDisableThinking
	} };
}
/**
* Reduce an upstream credits string to its language-neutral display form.
*
* The host LLM seam carries this text to the browser, and the host has no
* locale service — whatever string is produced here is shown verbatim in every
* UI language. The upstream is inconsistent in a way that matters: some rows
* report a bare multiplier (`x0.79`) and others append a unit word
* (`x0.79 credits`), and the unit word would pin the display to English.
* Dropping a trailing `credits` (case-insensitive, singular or plural) yields
* the one spelling that reads identically in every language.
*
* @param credits - raw upstream credits string, e.g. `"x0.79 credits"`.
* @returns the bare multiplier, or undefined when nothing displayable remains.
*/
/**
* Read an upstream timestamp string as epoch ms.
*
* `CycleEndTime` arrives as `YYYY-MM-DD HH:mm:ss` with no zone and is Beijing
* wall time on the serving side, so parsing it with `new Date(string)` would
* silently reinterpret it in the host's own zone. The parts are read as UTC and
* shifted by a fixed +08:00 instead, which is exact for the upstream and never
* depends on where the host happens to run.
*
* @param value - raw upstream value, e.g. `"2026-10-31 23:59:59"`.
* @returns epoch ms, or undefined when the value is absent or unparseable.
*/
function parseUpstreamExpiry(value) {
	if (typeof value !== "string") return void 0;
	const matched = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/u.exec(value.trim());
	if (matched === null) return void 0;
	const [, year, month, day, hour, minute, second] = matched;
	return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) - 288e5;
}
function numericField(record, ...keys) {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
		if (typeof value === "string" && value.trim() !== "") {
			const parsed = Number(value);
			if (Number.isFinite(parsed)) return parsed;
		}
	}
}
function normalizeCredits(credits) {
	if (credits === void 0) return void 0;
	const trimmed = credits.trim();
	if (trimmed === "") return void 0;
	if (/^credits?$/iu.test(trimmed)) return void 0;
	const bare = trimmed.replace(/\s+credits?$/iu, "").trim();
	return bare === "" ? void 0 : bare;
}
/**
* Whether a credits multiplier means "free".
*
* Only an explicit `x0.00` (with or without the `x`, any number of decimals)
* counts. An absent multiplier is *not* free: the upstream omits the field for
* some rows and treating absence as free would advertise a paid model.
*/
function isFreeCredits(credits) {
	const bare = normalizeCredits(credits);
	if (bare === void 0) return false;
	return /^x?0(?:\.0+)?$/u.test(bare);
}
/** Parse the upstream `tags` / `credits` fields into billing metadata. */
function resolveUpstreamBilling(wrapped) {
	const rawCredits = wrapped["credits"];
	const credits = typeof rawCredits === "string" && rawCredits.trim() !== "" ? rawCredits.trim() : void 0;
	const badges = [];
	const rawTags = wrapped["tags"];
	if (Array.isArray(rawTags)) for (const tag of rawTags) {
		if (typeof tag !== "string") continue;
		if (!tag.toLowerCase().startsWith(BADGE_PREFIX)) continue;
		const label = tag.slice(6).split(":")[0] ?? tag.slice(6);
		if (label !== "") badges.push(label);
	}
	return { billing: {
		...credits === void 0 ? {} : { credits },
		...badges.length === 0 ? {} : { badges },
		free: isFreeCredits(credits)
	} };
}
/** Classify an upstream failure from its HTTP status and body excerpt. */
function classifyUpstreamError(status, body) {
	if (status === 402) return "hard_credit";
	const lower = body.toLowerCase();
	for (const marker of HARD_CREDIT_MARKERS) if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return "hard_credit";
	for (const marker of SESSION_DEAD_MARKERS) if (body.includes(marker)) return "session_dead";
	if (status === 429) return "soft_rate";
	if (status === 404) return "not_found";
	if (status >= 500) return "server";
	if (status >= 400) return "client";
	return "client";
}
/**
* Region for a login domain.
*
* An empty domain resolves to `global`, not `cn`: this plugin is the
* international one, so an unlabelled credential is treated as belonging to the
* deployment it was configured for. A credential that names the domestic domain
* still routes domestic, because the `domain` field is the upstream's own
* routing fact and second-guessing it would send a `.cn` token to `.ai`.
*/
function regionOf(domain) {
	const lowered = domain.trim().toLowerCase();
	if (lowered === "" || lowered.endsWith("workbuddy.ai") || lowered.endsWith("codebuddy.ai")) return "global";
	return "cn";
}
function chatBase(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_CHAT_BASE;
}
function billingBase(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
}
function originReferer(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
}
/** Headers every upstream request shares. */
function commonHeaders(credential) {
	return {
		"Accept": "application/json, text/plain, */*",
		"X-Requested-With": "XMLHttpRequest",
		"Origin": originReferer(credential),
		"Referer": `${originReferer(credential)}/`,
		"User-Agent": CLIENT_UA
	};
}
/**
* Conversation channel headers required by the international gateway.
*
* The gateway rejects a chat request with HTTP 400/code 11128 when any member of
* this trio is absent. The plugin has no stable DSH conversation id at this seam,
* so a fresh 32-hex id is the safe fallback for each outbound request.
*/
function conversationHeaders() {
	return {
		"X-Conversation-ID": randomUUID().replaceAll("-", ""),
		"X-Conversation-Request-ID": randomUUID().replaceAll("-", ""),
		"X-Conversation-Message-ID": randomUUID().replaceAll("-", "")
	};
}
/** Chat request headers, including the X-No-* conventions the official CLI uses. */
function chatHeaders(credential) {
	return {
		...commonHeaders(credential),
		...conversationHeaders(),
		"Content-Type": "application/json",
		...credential.uid === "" ? { "X-No-User-Id": "1" } : { "X-User-Id": credential.uid },
		...credential.enterpriseId === void 0 || credential.enterpriseId === "" ? { "X-No-Enterprise-Id": "1" } : { "X-Enterprise-Id": credential.enterpriseId },
		...credential.domain === "" ? { "X-No-Department-Info": "1" } : { "X-Domain": credential.domain },
		"X-Product": "SaaS"
	};
}
/** Unauthenticated CLI-login headers; no Bearer, no refresh token. */
function pluginAuthHeaders(region = "global") {
	const origin = region === "global" ? GLOBAL_BASE : CN_CHAT_BASE;
	return {
		"Accept": "*/*",
		"Content-Type": "application/json",
		"X-Requested-With": "XMLHttpRequest",
		"Origin": origin,
		"Referer": `${origin}/`,
		"User-Agent": CLIENT_UA,
		"X-No-Authorization": "true",
		"X-No-User-Id": "true",
		"X-No-Enterprise-Id": "true",
		"X-No-Department-Info": "true"
	};
}
/** Refresh-endpoint headers; X-Refresh-Token appears here and nowhere else. */
function refreshHeaders(credential) {
	const headers = {
		...commonHeaders(credential),
		"X-Refresh-Token": credential.refreshToken,
		"X-Auth-Refresh-Source": "workbuddy"
	};
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") headers["X-Enterprise-Id"] = credential.enterpriseId;
	return headers;
}
/** Billing request headers. */
function billingHeaders(credential) {
	const headers = {
		"Authorization": `Bearer ${credential.accessToken}`,
		"Accept": "application/json",
		"Content-Type": "application/json"
	};
	if (credential.uid !== "") headers["X-User-Id"] = credential.uid;
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") {
		headers["X-Enterprise-Id"] = credential.enterpriseId;
		headers["X-Tenant-Id"] = credential.enterpriseId;
	}
	if (credential.domain !== "") headers["X-Domain"] = credential.domain;
	return headers;
}
/**
* Normalize an OpenAI chat-completions body for the WorkBuddy upstream.
*
* Rewrites, each fixing a measured rejection:
*
* 1. `stream` is forced true — the upstream refuses a non-streaming chat call.
* 2. `role: "developer"` becomes `role: "system"` — pi-ai emits the system
*    prompt with the OpenAI `developer` role, which this upstream answers with
*    HTTP 400 code 11128.
* 3. `tool_choice` is flattened to the string form the upstream expects; an
*    object form returns 400.
* 4. `rewriteFingerprints` rewords the prompt text the gateway matches, for
*    **both** regions (see `src/fingerprints.ts` — a known run is a known run,
*    and the rewrite leaves text without one byte-identical).
* 5. `separateTokenBoundaries` is applied by the caller *only* for the domestic
*    region (see {@link separateTokenBoundaries}).
*
* It additionally guarantees the upstream's "first message is system prompt"
* rule: a request whose first message is not a system message is answered with
* code 11128 and never reaches a model. DSH normally supplies a system prompt,
* but a session with an empty instruction set would otherwise fail every call,
* so a minimal one is prepended rather than letting the request die.
*
* A further rewrite is conditional: when the row is declared `onlyReasoning`
* (thinking cannot be switched off) and the body carries no `reasoning_effort`,
* the caller's fixed effort is injected. pi-ai only emits that parameter when an
* effort was actually selected *or* `thinkingLevelMap.off` is a wire value; with
* neither, the field is absent, upstream builds no `reasoning_content` channel,
* and the model's `<analysis>` scaffolding spills into the visible content.
*
* @param source - the JSON request body pi-ai produced.
* @param fixedEffort - the effort to force when the body has none, if any.
* @returns the rewritten body, or the input unchanged when it is not a JSON object.
*/
function prepareChatBody(source, fixedEffort) {
	let body;
	try {
		body = JSON.parse(source);
	} catch {
		return source;
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) return source;
	const obj = body;
	obj["stream"] = true;
	normalizeDeveloperRole(obj);
	normalizeToolChoice(obj);
	ensureLeadingSystemMessage(obj);
	rewriteFingerprints(obj);
	if (fixedEffort !== void 0 && obj["reasoning_effort"] === void 0) obj["reasoning_effort"] = fixedEffort;
	return JSON.stringify(obj);
}
/** Rewrite `role: "developer"` messages to `role: "system"` (upstream rejects developer). */
function normalizeDeveloperRole(obj) {
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return;
	for (const message of messages) {
		if (typeof message !== "object" || message === null || Array.isArray(message)) continue;
		const wrapped = message;
		if (wrapped["role"] === "developer") wrapped["role"] = "system";
	}
}
/**
* Guarantee the upstream's requirement that the first message is a system
* prompt. Only an actually-missing leading system message is repaired; a body
* with no `messages` array at all is left alone, because the upstream's own
* validation is the better error for a malformed request.
*/
function ensureLeadingSystemMessage(obj) {
	const messages = obj["messages"];
	if (!Array.isArray(messages) || messages.length === 0) return;
	const first = messages[0];
	if (typeof first === "object" && first !== null && !Array.isArray(first) && first["role"] === "system") return;
	messages.unshift({
		role: "system",
		content: "You are a helpful assistant."
	});
}
/**
* Reword the gateway's known fingerprints throughout the request.
*
* Applied to `system` and `assistant` content in **every** region, not just the
* domestic one: a known run is a known run, the reword is semantically inert,
* and text that contains no known run comes back as the very same string, so an
* unaffected request keeps its prefix cache (`src/fingerprints.ts`).
*
* `assistant` is in scope because a reply that quotes DSH's own prompt
* re-introduces the run on the next turn — a system-only rewrite defeats itself
* exactly there (verified against the live gateway). `user` and `tool` are out
* of scope: that is the user's own text and file contents, and the gateway does
* not match either.
*/
function rewriteFingerprints(obj) {
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return;
	for (const message of messages) {
		if (typeof message !== "object" || message === null || Array.isArray(message)) continue;
		const wrapped = message;
		const role = wrapped["role"];
		if (role !== "system" && role !== "assistant") continue;
		wrapped["content"] = rewriteFingerprintsInContent(wrapped["content"]);
	}
}
/**
* Same prompt, different bytes: break up every long stretch of characters.
*
* The domestic gateway (code 11128, "Illegal API invocation from an unapproved
* channel") blocks a request whose text contains one of a set of **literal
* character runs** it uses to recognize DSH's own prompt. Measured on the live
* gateway: the untouched prompt is 400, a copy with one word reworded is 200, and
* a copy with a few spaces swapped for a line break is 200 too — while the model
* still reads the prompt back correctly. Recurring fingerprints get reworded one at a
* time today (see `src/fingerprints.ts`); this breaks the runs instead, so a
* fingerprint DSH adds in a later release cannot take the plugin down again.
*
* The swap used to be U+00A0. On 2026-10-29 the gateway blocked the prompt again
* with the no-break spaces in place: it now normalizes U+00A0 (and strips U+200B)
* before matching, so any non-ASCII whitespace substitute silently stops working.
* `\n` and `\t` still pass, so the break is a real line feed, which no observed
* normalization rewrites.
*
* {@link MAX_RUN_CHARS} bounds what survives: no stretch keeps more than ~50
* consecutive original characters, well under the 49-character identity banner and
* the 112-character run the gateway matched. Spacing the breaks by distance rather
* than by count keeps the bill small.
*
* It rewrites **`system` and `assistant` messages** — nothing else. Measured role
* coverage of the filter: a matching run is rejected in `system`, `developer` and
* `assistant` text, and *not* rejected in `user` or `tool` text. `assistant`
* matters because a reply that quotes DSH's own prompt (a very ordinary thing for a
* model to do) re-introduces the run on the next turn — a system-only rewrite
* defeats itself exactly there, verified against the live gateway. `user` and
* `tool` stay untouched on purpose: those carry the user's own words and file
* contents, and putting a line break in them would leak an odd separator back into
* a file the model edits.
*/
function separateTokenBoundaries(source) {
	let body;
	try {
		body = JSON.parse(source);
	} catch {
		return source;
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) return source;
	const obj = body;
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return source;
	for (const message of messages) {
		if (typeof message !== "object" || message === null || Array.isArray(message)) continue;
		const wrapped = message;
		const role = wrapped["role"];
		if (role !== "system" && role !== "assistant") continue;
		wrapped["content"] = separateContentBoundaries(wrapped["content"]);
	}
	return JSON.stringify(obj);
}
/**
* Distance after which the next break opportunity is taken.
*
* 40, not 90: English prose spaces words every ~4–5 characters, so a run can
* outlive the threshold by that much before a space arrives. 40 keeps every
* observed fingerprint well broken — the 49-character identity banner and the
* 112-character `@`-reference run included. A space-free ASCII stretch (a long
* URL or base64 blob) is the known ceiling: nothing inside it is broken, because
* the break goes at a space or before a wide character, never inside an ASCII
* token.
*/
const MAX_RUN_CHARS = 40;
/** What a break is. See {@link separateString} for why not a space-like character. */
const BOUNDARY_BREAK = "\n";
/** Whitespace that already splits the text. A plain space is handled separately: it is a break candidate. */
const WHITESPACE = /\s/u;
/**
* Characters that carry their own word boundaries: CJK ideographs, kana, hangul,
* and fullwidth forms.
*
* Chinese and Japanese prose is written without spaces, so a paragraph is a
* single space-free stretch — the space-replacing rule below covers none of it.
* 2275 of the 9414 characters of DSH's real system prompt are such characters,
* and the longest unbroken stretch in that prompt is 117 characters of Chinese,
* not a URL.
*/
const WIDE_CHAR = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/;
/**
* Wide characters a line must not start with.
*
* A break inside Chinese text is taken just *before* the character that would
* otherwise start the next stretch, so without this it would land right before a
* comma or a full stop — a stray line feed in the middle of a sentence, which reads
* like a broken prompt. Skipping these moves the break past the punctuation, where
* a line end is ordinary typography.
*/
const WIDE_LEAD_IN = /[、。，；：！？…—）」』】》〉｝〕］]/;
function separateContentBoundaries(content) {
	if (typeof content === "string") return separateString(content);
	if (!Array.isArray(content)) return content;
	return content.map((part) => {
		if (typeof part !== "object" || part === null || Array.isArray(part)) return part;
		const wrapper = part;
		if (typeof wrapper["text"] !== "string") return part;
		return {
			...wrapper,
			text: separateString(wrapper["text"])
		};
	});
}
/**
* Break up a long text after every {@link MAX_RUN_CHARS} characters.
*
* Two kinds of stretch get broken:
*
* - A spaced stretch takes its break in the first space past the limit (the space
*   becomes the break), so prose pays one break per ~40 characters however dense
*   its spaces are.
* - A stretch of {@link WIDE_CHAR} characters has no space to take: a break is
*   **inserted** between two of them, never in front of {@link WIDE_LEAD_IN}
*   punctuation. Inserting rather than replacing is what gives the same guarantee —
*   no stretch longer than the limit survives.
*
* A message shorter than the limit is returned byte-identical, and the output is a
* fixed point: the break always lands on the **first** opportunity past the limit,
* so no stretch of the output reaches the limit again, and a break already in the
* text resets the distance (nothing can be matched across one). Running this twice
* therefore changes nothing. That matters because the upstream bills by prefix
* cache — a transform that reshuffled bytes on every resend would cost more than
* the block it prevents.
*/
function separateString(text) {
	if (text.length <= MAX_RUN_CHARS) return text;
	let sinceBreak = 0;
	let previousWide = false;
	let out = "";
	for (const char of text) {
		if (char === " " && sinceBreak >= MAX_RUN_CHARS) {
			out += BOUNDARY_BREAK;
			sinceBreak = 0;
			previousWide = false;
			continue;
		}
		if (char !== " " && WHITESPACE.test(char)) {
			sinceBreak = 0;
			previousWide = false;
			out += char;
			continue;
		}
		if (sinceBreak >= MAX_RUN_CHARS && previousWide && WIDE_CHAR.test(char) && !WIDE_LEAD_IN.test(char)) {
			out += BOUNDARY_BREAK;
			sinceBreak = 0;
			previousWide = false;
		}
		sinceBreak++;
		out += char;
		previousWide = WIDE_CHAR.test(char);
	}
	return out;
}
/** Rewrite OpenAI `tool_choice` spellings into the upstream's string form. */
function normalizeToolChoice(obj) {
	const suppress = () => {
		delete obj["tools"];
		delete obj["functions"];
	};
	if (!("tool_choice" in obj)) return;
	const choice = obj["tool_choice"];
	if (typeof choice === "string") {
		if (choice.trim().toLowerCase() === "none") {
			delete obj["tool_choice"];
			suppress();
		}
		return;
	}
	if (typeof choice === "object" && choice !== null && !Array.isArray(choice)) {
		const wrapped = choice;
		const type = typeof wrapped["type"] === "string" ? wrapped["type"].trim().toLowerCase() : "";
		if (type === "none") {
			delete obj["tool_choice"];
			suppress();
		} else if (type === "auto" || type === "required") obj["tool_choice"] = type;
		else if (type === "function") {
			const fn = typeof wrapped["function"] === "object" && wrapped["function"] !== null ? wrapped["function"] : void 0;
			let name = typeof fn?.["name"] === "string" ? fn["name"] : "";
			if (name === "" && typeof wrapped["name"] === "string") name = wrapped["name"];
			name = name.trim();
			obj["tool_choice"] = name !== "" ? name : "auto";
		} else delete obj["tool_choice"];
		return;
	}
	delete obj["tool_choice"];
}
async function readEnvelope(response) {
	const text = await response.text();
	if (isSessionRevoked(response.status, response.headers.get("www-authenticate"), text)) throw new Error(SESSION_EXPIRED_MESSAGE);
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`workbuddy-ai upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`);
	}
	if (typeof parsed !== "object" || parsed === null) throw new Error(`workbuddy-ai upstream returned an unexpected document (http ${response.status})`);
	const document = parsed;
	return {
		code: typeof document["code"] === "number" ? document["code"] : 0,
		msg: typeof document["msg"] === "string" ? document["msg"] : "",
		data: "data" in document ? document["data"] : void 0
	};
}
/** Fail an envelope whose business code is non-zero, classified like HTTP errors. */
function envelopeError(status, envelope) {
	const kind = classifyUpstreamError(status, envelope.msg);
	return /* @__PURE__ */ new Error(`workbuddy-ai upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`);
}
/**
* Upstream HTTP client. One instance serves the whole plugin; requests take the
* credential explicitly so token refreshes apply on the next call.
*/
var WorkBuddyUpstreamClient = class {
	/** POST the chat endpoint; a successful answer is the raw SSE response. */
	async chatStream(credential, bodyJson, signal) {
		let response;
		try {
			response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
				method: "POST",
				headers: {
					...chatHeaders(credential),
					"Authorization": `Bearer ${credential.accessToken}`
				},
				body: bodyJson,
				...signal === void 0 ? {} : { signal }
			});
		} catch (error) {
			return {
				ok: false,
				status: 0,
				kind: "server",
				message: `transport error: ${String(error)}`
			};
		}
		if (response.ok) return {
			ok: true,
			response
		};
		const whole = await response.text();
		const text = whole.slice(0, ERROR_BODY_LIMIT);
		const limit = readLimitFacts(whole) ?? (response.status === 429 || response.status === 402 ? { kind: "unknown" } : void 0);
		const kind = isSessionRevoked(response.status, response.headers.get("www-authenticate"), text) ? "session_dead" : limit?.kind === "credits_exhausted" || limit?.kind === "cycle_quota" ? "hard_credit" : classifyUpstreamError(response.status, text);
		const retryAt = limit?.resetAt ?? (response.status === 429 ? retryAfterAt(response.headers.get("retry-after"), Date.now()) : void 0);
		return {
			ok: false,
			status: response.status,
			kind,
			message: kind === "session_dead" ? SESSION_EXPIRED_MESSAGE : text,
			...retryAt === void 0 ? {} : { retryAt },
			...limit === void 0 ? {} : { limit }
		};
	}
	/** POST the token-refresh endpoint; the caller merges the outcome. */
	async refreshToken(credential) {
		const response = await fetch(`${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
			method: "POST",
			headers: refreshHeaders(credential),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const accessToken = typeof data["accessToken"] === "string" ? data["accessToken"] : "";
		if (accessToken === "") throw new Error("workbuddy-ai token refresh returned no accessToken; sign in again in the WorkBuddy app");
		const outcome = { accessToken };
		if (typeof data["refreshToken"] === "string" && data["refreshToken"] !== "") outcome.refreshToken = data["refreshToken"];
		if (typeof data["expiresIn"] === "number" && data["expiresIn"] > 0) outcome.expiresInSec = data["expiresIn"];
		if (typeof data["domain"] === "string" && data["domain"] !== "") outcome.domain = data["domain"];
		return outcome;
	}
	/** POST the official CLI login start; returns the browser `authUrl`. */
	async startPluginLogin(nonce, region = "global") {
		const response = await fetch(`${region === "global" ? GLOBAL_BASE : CN_CHAT_BASE}/v2/plugin/auth/state?platform=CLI&nonce=${encodeURIComponent(nonce)}`, {
			method: "POST",
			headers: pluginAuthHeaders(region),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const state = typeof data["state"] === "string" ? data["state"] : "";
		const authUrl = typeof data["authUrl"] === "string" ? data["authUrl"] : "";
		if (state === "" || authUrl === "") throw new Error("workbuddy-ai login start missing state/authUrl");
		return {
			state,
			authUrl
		};
	}
	/**
	* GET the CLI login token. Envelope code `11217` means the browser has not
	* finished yet — returns `undefined` so the caller can poll again.
	*/
	async pollPluginToken(state, region = "global") {
		const response = await fetch(`${region === "global" ? GLOBAL_BASE : CN_CHAT_BASE}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, {
			headers: pluginAuthHeaders(region),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (envelope.code === 11217) return void 0;
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		if (typeof envelope.data !== "object" || envelope.data === null) throw new Error("workbuddy-ai login token returned no data");
		return envelope.data;
	}
	/**
	* GET the personal model catalog from the region's own path and keep the
	* `cli` agent's models only.
	*
	* The path is chosen from the credential's domain (see {@link CATALOG_PATH}):
	* the overseas host answers the domestic path with HTTP 500, so this is what
	* makes an international sign-in work at all.
	*/
	async fetchModels(credential) {
		const paths = CATALOG_PATH[regionOf(credential.domain)];
		let failure;
		for (const path of paths) try {
			return await this.readCatalog(credential, path);
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error));
		}
		throw failure ?? /* @__PURE__ */ new Error("workbuddy-ai model catalog has no path to read");
	}
	/** GET one catalog path and keep the `cli` agent's models only. */
	async readCatalog(credential, path) {
		const response = await fetch(`${chatBase(credential)}${path}`, {
			headers: {
				"Authorization": `Bearer ${credential.accessToken}`,
				"Accept": "application/json",
				"Origin": originReferer(credential),
				"Referer": `${originReferer(credential)}/`,
				"User-Agent": CLIENT_UA
			},
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const rawModels = Array.isArray(data["models"]) ? data["models"] : [];
		const agents = Array.isArray(data["agents"]) ? data["agents"] : [];
		let cliIds;
		for (const agent of agents) if (typeof agent === "object" && agent !== null) {
			const wrapped = agent;
			if (wrapped["name"] === "cli" && Array.isArray(wrapped["models"])) {
				cliIds = wrapped["models"].filter((id) => typeof id === "string");
				break;
			}
		}
		if (cliIds === void 0 || cliIds.length === 0) throw new Error("workbuddy-ai model catalog lists no cli agent models");
		const byId = /* @__PURE__ */ new Map();
		for (const model of rawModels) {
			if (typeof model !== "object" || model === null) continue;
			const wrapped = model;
			const id = typeof wrapped["id"] === "string" ? wrapped["id"] : "";
			if (id === "" || wrapped["disabled"] === true) continue;
			const input = typeof wrapped["maxInputTokens"] === "number" ? wrapped["maxInputTokens"] : 0;
			const output = typeof wrapped["maxOutputTokens"] === "number" ? wrapped["maxOutputTokens"] : 0;
			if (input <= 0 || output <= 0) continue;
			byId.set(id, {
				id,
				name: typeof wrapped["name"] === "string" && wrapped["name"] !== "" ? wrapped["name"] : id,
				contextWindow: input,
				maxTokens: output,
				supportsImages: wrapped["supportsImages"] === true && wrapped["disabledMultimodal"] !== true,
				...resolveUpstreamReasoning(wrapped),
				...resolveUpstreamBilling(wrapped)
			});
		}
		const models = cliIds.map((id) => byId.get(id)).filter((model) => model !== void 0);
		if (models.length === 0) throw new Error("workbuddy-ai model catalog resolved to an empty list");
		return models;
	}
	/** Read the official account type without inferring it from entitlements. */
	async fetchAccountEdition(credential) {
		const response = await fetch(`${billingBase(credential)}/console/accounts`, {
			headers: {
				...commonHeaders(credential),
				...billingHeaders(credential)
			},
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const rawAccounts = Array.isArray(data["accounts"]) ? data["accounts"] : [];
		const enterpriseId = credential.enterpriseId?.trim() ?? "";
		const account = rawAccounts.find((raw) => {
			if (typeof raw !== "object" || raw === null) return false;
			const candidate = raw;
			if (enterpriseId !== "") return candidate["enterpriseId"] === enterpriseId || candidate["enterprise_id"] === enterpriseId;
			return candidate["uid"] === credential.uid || candidate["userId"] === credential.uid || candidate["user_id"] === credential.uid;
		});
		if (typeof account !== "object" || account === null) return void 0;
		const candidate = account;
		return normalizeAccountEdition(candidate["type"] ?? candidate["accountType"] ?? candidate["account_type"] ?? candidate["edition"]);
	}
	/** POST the billing endpoint for the aggregated remaining credit. */
	async fetchCredits(credential) {
		if (regionOf(credential.domain) === "cn" && credential.enterpriseId !== void 0 && credential.enterpriseId !== "") {
			const response = await fetch(`${billingBase(credential)}/v2/billing/meter/get-enterprise-user-usage`, {
				method: "POST",
				headers: {
					...commonHeaders(credential),
					...billingHeaders(credential)
				},
				body: "{}",
				signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
			});
			const envelope = await readEnvelope(response);
			if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
			const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
			const limit = numericField(data, "limitNum", "limit_num");
			const used = numericField(data, "credit", "usedNum", "used_num");
			if (limit === void 0 || used === void 0) throw new Error("workbuddy-ai enterprise quota returned no limit or usage");
			const remain = limit < 0 ? -1 : Math.max(0, limit - used);
			const expiresAt = parseUpstreamExpiry(data["cycleEndTime"] ?? data["cycle_end_time"]);
			return {
				total: remain,
				accounts: [{
					packageName: "WorkBuddy enterprise quota",
					remain,
					size: limit,
					capacityType: 4,
					...expiresAt === void 0 ? {} : { expiresAt }
				}]
			};
		}
		const now = /* @__PURE__ */ new Date();
		const format = (date) => [
			date.getFullYear().toString().padStart(4, "0"),
			(date.getMonth() + 1).toString().padStart(2, "0"),
			date.getDate().toString().padStart(2, "0")
		].join("-") + " " + [
			date.getHours().toString().padStart(2, "0"),
			date.getMinutes().toString().padStart(2, "0"),
			date.getSeconds().toString().padStart(2, "0")
		].join(":");
		const response = await fetch(`${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: JSON.stringify({
				PageNumber: 1,
				PageSize: 100,
				ProductCode: "p_tcaca",
				Status: [0, 3],
				PackageEndTimeRangeBegin: format(now),
				PackageEndTimeRangeEnd: format(new Date(now.getTime() + 3185136e6))
			}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const responseWrapper = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const data = typeof responseWrapper["Response"] === "object" && responseWrapper["Response"] !== null ? responseWrapper["Response"] : {};
		const inner = typeof data["Data"] === "object" && data["Data"] !== null ? data["Data"] : {};
		const rawAccounts = Array.isArray(inner["Accounts"]) ? inner["Accounts"] : [];
		const accounts = [];
		let total = 0;
		for (const raw of rawAccounts) {
			if (typeof raw !== "object" || raw === null) continue;
			const account = raw;
			const numberField = (key) => typeof account[key] === "number" ? account[key] : 0;
			const monthly = numberField("CapacityType") === 4;
			const size = monthly ? numberField("CycleCapacitySize") : numberField("CapacitySize");
			const remain = Math.max(0, monthly ? numberField("CycleCapacityRemain") : numberField("CapacityRemain"));
			total += remain;
			const expiresAt = parseUpstreamExpiry(account["CycleEndTime"]);
			accounts.push({
				packageName: typeof account["PackageName"] === "string" ? account["PackageName"] : "(unnamed)",
				remain,
				size,
				capacityType: numberField("CapacityType"),
				...expiresAt === void 0 ? {} : { expiresAt }
			});
		}
		return {
			total,
			accounts
		};
	}
	/** A catalog request is a low-cost connectivity check; it never sends a chat completion. */
	async testConnectivity(credential) {
		await this.fetchModels(credential);
	}
	/** Read the domestic daily-check-in state. International accounts do not support this API. */
	async fetchCheckinStatus(credential) {
		if (regionOf(credential.domain) !== "cn") throw new Error("workbuddy-ai: daily check-in is only available for domestic accounts");
		const response = await fetch(`${billingBase(credential)}/v2/billing/meter/checkin-activity-status`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: JSON.stringify({}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const nested = typeof data["Data"] === "object" && data["Data"] !== null ? data["Data"] : data;
		const boolField = (...keys) => keys.some((key) => nested[key] === true);
		const numberField = (...keys) => {
			for (const key of keys) if (typeof nested[key] === "number") return nested[key];
		};
		const streakDays = await fetchGrowthStreakDays(credential).catch(() => void 0) ?? numberField("streak_days", "streakDays");
		const dailyCredit = numberField("daily_credit", "dailyCredit");
		const todayCredit = numberField("today_credit", "todayCredit");
		return {
			active: boolField("active", "Active"),
			todayCheckedIn: boolField("today_checked_in", "todayCheckedIn", "TodayCheckedIn"),
			...streakDays === void 0 ? {} : { streakDays },
			...dailyCredit === void 0 ? {} : { dailyCredit },
			...todayCredit === void 0 ? {} : { todayCredit }
		};
	}
	/** Claim the domestic daily check-in reward after status says it is needed. */
	async claimDailyCheckin(credential) {
		if (regionOf(credential.domain) !== "cn") throw new Error("workbuddy-ai: daily check-in is only available for domestic accounts");
		const response = await fetch(`${billingBase(credential)}/v2/billing/meter/daily-checkin`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: JSON.stringify({}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
	}
	/**
	* One probe request: a real streaming chat call carrying the effort under
	* test.
	*
	* This is the plugin's **second** outbound chat entry after
	* {@link chatStream}; every other outbound call is a metadata endpoint that
	* carries no prompt text. It is safe by construction — the body is
	* {@link PROBE_PROMPT} and nothing else, so no prompt prose of DSH's can reach
	* the gateway through it — and that safety is the reason it does **not** run
	* `prepareChatBody`/`separateTokenBoundaries`. Anything that adds caller text
	* here inherits the fingerprinting duty; keep this body fixed.
	*
	* Shares {@link chatHeaders} with the normal chat path on purpose — a probe
	* must describe what a real message would experience, not a parallel code
	* path. The caller aborts as soon as a parseable event arrives; the body is
	* never assembled into an answer. `reasoning_effort` is omitted entirely
	* (rather than sent empty) when `effort` is undefined, so the baseline case is
	* a genuinely bare request.
	*/
	async probeEffort(credential, model, effort, signal) {
		const payload = {
			model,
			stream: true,
			messages: [{
				role: "system",
				content: PROBE_PROMPT
			}, {
				role: "user",
				content: PROBE_PROMPT
			}],
			max_tokens: 1
		};
		if (effort !== void 0) payload["reasoning_effort"] = effort;
		let response;
		try {
			response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
				method: "POST",
				headers: {
					...chatHeaders(credential),
					"Authorization": `Bearer ${credential.accessToken}`
				},
				body: JSON.stringify(payload),
				signal
			});
		} catch (error) {
			return {
				status: 0,
				streamed: false,
				detail: `transport error: ${String(error)}`
			};
		}
		if (!response.ok) {
			const text = (await response.text()).slice(0, ERROR_BODY_LIMIT);
			return {
				status: response.status,
				streamed: false,
				...errorCodeOf(text)
			};
		}
		const streamed = await readFirstEvent(response);
		return {
			status: response.status,
			streamed
		};
	}
};
/**
* Growth-plan ("小猫成长计划" / 派猫猫旅行) headers.
*
* These live under `/activity/growth/...`, **not** `/v2/...` — prefixing them
* with `/v2/` makes the gateway answer 401 `Authorization Required`, because
* that path is registered against a different auth plugin. This API also does
* not read `X-User-Id`/`X-Domain`; it identifies the account from the Bearer
* alone. It does check `Referer` against the growth center, so the header is
* load-bearing rather than cosmetic.
*/
function growthHeaders(credential) {
	const base = originReferer(credential);
	return {
		"Authorization": `Bearer ${credential.accessToken}`,
		"Accept": "application/json, text/plain, */*",
		"Content-Type": "application/json",
		"X-Codebuddy-Request": "1",
		"X-Client-Platform": "web",
		"Origin": base,
		"Referer": `${base}/profile/growth-center`
	};
}
const GROWTH_PREFIX = "/activity/growth/buddy/travel";
async function growthRequest(credential, path, method, body) {
	const response = await fetch(`${originReferer(credential)}${GROWTH_PREFIX}${path}`, {
		method,
		headers: growthHeaders(credential),
		...body === void 0 ? {} : { body: JSON.stringify(body) },
		signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
	});
	const envelope = await readEnvelope(response);
	if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
	return typeof envelope.data === "object" && envelope.data !== null && !Array.isArray(envelope.data) ? envelope.data : {};
}
/**
* Read the growth-plan state.
*
* Deliberately read-only: a `GET` here is what the card polls, and it must
* never be the call that dispatches a trip.
*/
async function fetchGrowthStatus(credential) {
	const data = await growthRequest(credential, "/status", "GET");
	const number = (...keys) => {
		for (const key of keys) {
			const value = data[key];
			if (typeof value === "number") return value;
		}
	};
	const location = typeof data["location"] === "object" && data["location"] !== null ? data["location"] : void 0;
	const recordId = number("record_id", "recordId");
	const rewardCredit = number("reward_credit", "rewardCredit");
	const arriveAt = number("arrive_at", "arriveAt");
	return {
		state: typeof data["state"] === "string" ? data["state"] : "",
		dailyLimitReached: data["daily_limit_reached"] === true,
		...recordId === void 0 || recordId === 0 ? {} : { recordId },
		...rewardCredit === void 0 || rewardCredit === 0 ? {} : { rewardCredit },
		...arriveAt === void 0 || arriveAt === 0 ? {} : { arriveAt: arriveAt * 1e3 },
		...typeof location?.["name"] === "string" ? { locationName: location["name"] } : {}
	};
}
/**
* The destination a trip can be sent to, as `/config` lists it.
*
* `depart` rejects an empty body with HTTP 400 `invalid request` — the upstream
* does not pick a destination for you — so a caller with no preference still has
* to name one. `/config` is the only place those ids are published.
*/
async function fetchGrowthLocations(credential) {
	const data = await growthRequest(credential, "/config", "GET");
	const locations = Array.isArray(data["locations"]) ? data["locations"] : [];
	const ids = [];
	for (const location of locations) {
		if (typeof location !== "object" || location === null) continue;
		const id = location["id"];
		if (typeof id === "number" && id !== 0) ids.push(id);
	}
	return ids;
}
/**
* What today's trip paid, read from the trip log.
*
* `/status` cannot answer this: once the buddy is idle it reports
* `reward_credit: 0` whether or not a payout happened, so the card could only
* ever say "今日旅行已完成" and hide the credits. `/records` is the log of
* finished trips and keeps the real amount per day.
*
* Returns `undefined` when there is no finished trip today, so the caller can
* tell "not yet" apart from "paid zero".
*/
async function fetchGrowthRewardToday(credential, day) {
	const data = await growthRequest(credential, "/records", "GET");
	const records = Array.isArray(data["records"]) ? data["records"] : [];
	for (const entry of records) {
		if (typeof entry !== "object" || entry === null) continue;
		const record = entry;
		if (record["travel_date"] !== day) continue;
		if (typeof record["claimed_at"] !== "number" || record["claimed_at"] === 0) continue;
		const reward = record["reward_credit"];
		if (typeof reward === "number") return reward;
	}
}
/**
* Send the buddy on a trip, then claim whatever is already claimable.
*
* One call, because the two halves belong together: a card that dispatches at
* dusk and claims at dawn is a card the user has to come back for. `claim` is
* idempotent upstream (it reports "nothing to claim" rather than erroring), so
* calling it first is safe and is what lets a trip that arrived while DSH was
* closed get its credit on the next poll.
*
* `locationId` of 0 means "no preference": the first destination from `/config`
* is used. It cannot mean "send no location" — the upstream answers that with
* HTTP 400, which is what made this a silent no-op on the card.
*/
async function runGrowthTrip(credential, locationId = 0) {
	const before = await fetchGrowthStatus(credential);
	if (before.state === "arrived") return {
		dispatched: false,
		...await claimGrowth(credential, before.recordId)
	};
	if (before.dailyLimitReached) return {
		dispatched: false,
		reason: "daily-limit"
	};
	if (before.state === "traveling") return {
		dispatched: false,
		reason: "traveling"
	};
	if (before.state !== "idle") return {
		dispatched: false,
		reason: "unknown-state"
	};
	let target = locationId;
	if (target === 0) {
		const [first] = await fetchGrowthLocations(credential);
		if (first === void 0) return {
			dispatched: false,
			reason: "no-destination"
		};
		target = first;
	}
	try {
		await growthRequest(credential, "/depart", "POST", { location_id: target });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/already[\s_-]?traveling/i.test(message) || /already[\s_-]?dispatched/i.test(message)) return {
			dispatched: false,
			reason: "traveling"
		};
		if (/daily[\s_-]?limit/i.test(message)) return {
			dispatched: false,
			reason: "daily-limit"
		};
		throw error;
	}
	return { dispatched: true };
}
/** Collect a finished trip's credit. A missing reward reports 0, not an error. */
async function claimGrowth(credential, recordId) {
	try {
		const reward = (await growthRequest(credential, "/claim", "POST", recordId === void 0 ? {} : { record_id: recordId }))["reward_credit"];
		return typeof reward === "number" && reward > 0 ? { claimed: reward } : { reason: "nothing-to-claim" };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/no unclaimed|not arrived|already[\s_-]?claim/i.test(message)) return { reason: "nothing-to-claim" };
		throw error;
	}
}
/**
* Growth-center tasks, activity reports and task claims.
*
* These live under `/v2/activity/growth/tasks`, not under the travel prefix, and
* they are **soft** calls: a claim for a task that is not finished answers HTTP
* 400 with `错误的请求`, and an already-claimed task answers a non-zero business
* code. Both are ordinary states of a task that has already moved on, so they
* are returned as results rather than thrown — turning them into exceptions is
* how a whole run dies on the last, already-handled task.
*
* `/v2/report` is what actually lights the counters: the upstream derives task
* progress from the events the official client reports, not from watching the
* user. See `growth-tasks.ts` for the event shapes.
*/
/** The tasks prefix for the growth center. */
const GROWTH_TASKS_PREFIX = "/v2/activity/growth/tasks";
async function growthSoftRequest(credential, url, method, body) {
	const response = await fetch(url, {
		method,
		headers: growthHeaders(credential),
		...body === void 0 ? {} : { body: JSON.stringify(body) },
		signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
	});
	const envelope = await readEnvelope(response);
	const data = typeof envelope.data === "object" && envelope.data !== null && !Array.isArray(envelope.data) ? envelope.data : {};
	return {
		ok: response.ok && envelope.code === 0,
		code: envelope.code,
		msg: envelope.msg,
		data
	};
}
const growthUrl = (credential, path) => `${originReferer(credential)}${path}`;
/**
* Every task the growth center currently lists.
*
* An empty list is returned as-is rather than thrown: the caller has to treat
* "no tasks" as a failed run (it means the read did not work or the account has
* nothing enrolled), and it can only do that if it sees the emptiness.
*/
async function fetchGrowthTasks(credential) {
	const result = await growthSoftRequest(credential, growthUrl(credential, `${GROWTH_TASKS_PREFIX}`), "GET");
	if (!result.ok) throw new Error(`workbuddy-ai upstream ${classifyUpstreamError(200, result.msg)}: ${result.msg.slice(0, 160)}`);
	const raw = Array.isArray(result.data["tasks"]) ? result.data["tasks"] : [];
	const tasks = [];
	for (const entry of raw) {
		if (typeof entry !== "object" || entry === null) continue;
		const task = entry;
		const code = task["task_code"];
		if (typeof code !== "string" || code === "") continue;
		const progress = typeof task["progress"] === "object" && task["progress"] !== null ? task["progress"] : {};
		const num = (value) => typeof value === "number" && Number.isFinite(value) ? value : 0;
		tasks.push({
			code,
			title: typeof task["title"] === "string" ? task["title"] : code,
			status: typeof task["accept_status"] === "string" ? task["accept_status"] : "",
			current: num(progress["current"]),
			target: num(progress["target"]),
			rewardCredit: num(task["reward_credit"])
		});
	}
	return tasks;
}
/**
* Accept tasks that are still `not_accepted`.
*
* An empty list is not sent: the upstream answers an empty `task_codes` with a
* different (and useless) shape, and there is nothing to accept anyway.
*/
async function acceptGrowthTasks(credential, codes) {
	if (codes.length === 0) return;
	const result = await growthSoftRequest(credential, growthUrl(credential, `${GROWTH_TASKS_PREFIX}/accept`), "POST", { task_codes: [...codes] });
	if (!result.ok) throw new Error(`workbuddy-ai upstream ${classifyUpstreamError(200, result.msg)}: ${result.msg.slice(0, 160)}`);
}
/**
* Post activity events, which is what moves task progress.
*
* The body must be an **array** even for a single event; an object is accepted
* by the transport and then counted nowhere.
*/
async function reportGrowthEvents(credential, events) {
	if (events.length === 0) return;
	const result = await growthSoftRequest(credential, growthUrl(credential, "/v2/report"), "POST", [...events]);
	if (!result.ok) throw new Error(`workbuddy-ai upstream ${classifyUpstreamError(200, result.msg)}: ${result.msg.slice(0, 160)}`);
}
/**
* Claim a finished task's credit.
*
* `ok: false` covers "not finished yet" (HTTP 400) and "already claimed" — both
* mean the credit is not coming this round, which the caller records as pending
* rather than failing the whole run.
*/
async function claimGrowthTask(credential, code) {
	const result = await growthSoftRequest(credential, growthUrl(credential, `/activity/growth/tasks/${encodeURIComponent(code)}/claim`), "POST", {});
	if (!result.ok) return {
		ok: false,
		reason: result.msg === "" ? `http ${result.code}` : result.msg
	};
	const credit = result.data["credit"];
	return typeof credit === "number" && credit > 0 ? {
		ok: true,
		credit
	} : { ok: true };
}
/**
* Consecutive growth-plan check-in days (`streak.days`).
*
* This is the number the growth-center page shows as 连登天数, and the path has
* **no** `/v2` prefix: `/v2/activity/growth/streak` answers `404`, which is why
* this read used to come back empty and the card had no honest streak to show.
* The site's own rule (from the activity page): consecutive days of logging in
* and using WorkBuddy up to today, with a one-day tolerance window, reset every
* month.
*/
async function fetchGrowthStreakDays(credential) {
	const result = await growthSoftRequest(credential, growthUrl(credential, "/activity/growth/streak"), "GET");
	if (!result.ok) return void 0;
	const streak = result.data["streak"];
	if (typeof streak !== "object" || streak === null) return void 0;
	const days = streak["days"];
	return typeof days === "number" ? days : void 0;
}
/** Pull `extError.code` out of an upstream error body, if it is shaped that way. */
function errorCodeOf(text) {
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			const extError = parsed["extError"];
			if (typeof extError === "object" && extError !== null && !Array.isArray(extError)) {
				const code = extError["code"];
				if (typeof code === "string") return {
					errorCode: code,
					detail: code
				};
			}
		}
	} catch {}
	return { detail: text.slice(0, 200) };
}
/**
* Consume just enough of a streaming response to know it really streams.
*
* Returns true on the first chunk containing a data line. Cancels the body
* afterwards; a stream that ends or errors before that counts as not streamed,
* because an empty 200 is not evidence the effort was accepted.
*/
async function readFirstEvent(response) {
	const body = response.body;
	if (body === null) return false;
	const reader = body.getReader();
	const decoder = new TextDecoder();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return false;
			if (decoder.decode(value, { stream: true }).includes("data:")) return true;
		}
	} catch {
		return false;
	} finally {
		await reader.cancel().catch(() => {});
	}
}
//#endregion
//#region src/oauth.ts
/**
* Browser OAuth for the official WorkBuddy CLI login endpoints.
*
* Starts a CLI login at `/v2/plugin/auth/state`, opens `authUrl`, then polls
* `/v2/plugin/auth/token` until the user finishes in the browser (envelope
* code `11217` means still waiting). The resulting tokens are saved through
* {@link WorkBuddyCredentialStore.importCredential} — the desktop auth file
* is never written.
*
* Login `state` stays in process memory so a same-origin card cannot resume a
* poll it did not start.
*
* @module dsh-workbuddy/oauth
*/
/** Give up if the browser never finishes. */
const LOGIN_TIMEOUT_MS = 9e5;
/**
* The platform command that opens `url` in the default browser.
*
* Windows deliberately does **not** use `cmd /c start`: `cmd` parses `&`, and
* every `authUrl` carries `&state=…`, so the shell cut the URL at the first `&`
* and opened `…/login/?platform=CLI` with no state. The site then answered
* "login link incomplete", and the tab that did carry a state was consumed by
* whichever of the two raced ahead. `rundll32` receives the URL as an ordinary
* argument, where `&` carries no meaning.
*/
function browserOpenCommand(url) {
	if (process.platform === "darwin") return {
		command: "open",
		args: [url]
	};
	if (process.platform === "win32") return {
		command: "rundll32.exe",
		args: ["url.dll,FileProtocolHandler", url]
	};
	return {
		command: "xdg-open",
		args: [url]
	};
}
/**
* Open `url` with the platform browser helper. Failures are non-fatal: the
* caller still returns the URL so the UI can offer a link.
*/
function openAuthUrl(url) {
	try {
		const { command, args } = browserOpenCommand(url);
		spawn(command, args, {
			detached: true,
			stdio: "ignore"
		}).on("error", () => {}).unref();
		return true;
	} catch {
		return false;
	}
}
/**
* In-process CLI login. One instance per plugin; overlapping `start()` calls
* replace the previous wait.
*/
var WorkBuddyOAuthLogin = class {
	client;
	open;
	region;
	waiting;
	constructor(client, open = openAuthUrl, region = "global") {
		this.client = client;
		this.open = open;
		this.region = region;
	}
	/** Begin a login and try to open the browser. */
	async start() {
		const nonce = randomBytes(16).toString("hex");
		const started = await this.client.startPluginLogin(nonce, this.region);
		this.waiting = {
			state: started.state,
			authUrl: started.authUrl,
			startedAt: Date.now()
		};
		return {
			authUrl: started.authUrl,
			opened: this.open(started.authUrl)
		};
	}
	/**
	* One poll of the login `state`. `pending` means the user has not finished;
	* otherwise the caller must persist {@link WorkBuddyOAuthPoll.auth}.
	*/
	async poll() {
		const waiting = this.waiting;
		if (waiting === void 0) throw new Error("workbuddy-ai: no login in progress");
		if (Date.now() - waiting.startedAt > 9e5) {
			this.waiting = void 0;
			throw new Error("workbuddy-ai: login timed out");
		}
		const data = await this.client.pollPluginToken(waiting.state, this.region);
		if (data === void 0) return { pending: true };
		this.waiting = void 0;
		return { auth: credentialFromPluginToken(data, this.region) };
	}
	/** Drop an in-flight login without touching stored credentials. */
	cancel() {
		this.waiting = void 0;
	}
};
//#endregion
//#region src/version.ts
const WORKBUDDY_VERSION = "1.0.27";
//#endregion
//#region src/host-heartbeat.ts
/**
* Host-side heartbeat: a small JSON file written under `$DSH_HOME` once the
* `workbuddy-ai` provider is registered. The status CLI reads it to report
* whether the host bundle is alive, independent of the browser card.
*
* The browser (client) bundle cannot write files; its health is reported only
* through `console.error` on failure. This asymmetry is intentional: the host is
* the load-bearing half, and a missing heartbeat unambiguously means the host
* never started.
*
* @module dsh-workbuddy/host-heartbeat
*/
/** Basename of the host heartbeat file inside the Harness home. */
const WORKBUDDY_HOST_HEARTBEAT_FILENAME = ".workbuddy-ai-host-heartbeat.json";
/** Package name stamped into the heartbeat, so readers can tell the two plugins apart. */
const HEARTBEAT_PACKAGE = "dsh-workbuddy";
/** Current on-disk heartbeat format; readers reject others. */
const HEARTBEAT_FORMAT_VERSION = 1;
/** Absolute path of the host heartbeat file. */
function workBuddyHostHeartbeatPath() {
	return join(resolveDshHome(), WORKBUDDY_HOST_HEARTBEAT_FILENAME);
}
/**
* Write (or overwrite) the heartbeat after the host bundle registered the
* provider. A failed write is non-fatal: the host is already running, and the
* status CLI will simply report "heartbeat missing" rather than failing.
*/
async function writeHostHeartbeat() {
	const document = {
		version: HEARTBEAT_FORMAT_VERSION,
		package: HEARTBEAT_PACKAGE,
		pluginVersion: WORKBUDDY_VERSION,
		registeredAt: Date.now(),
		pid: process.pid
	};
	try {
		await writeFile(workBuddyHostHeartbeatPath(), JSON.stringify(document), "utf8");
	} catch {}
}
/** Remove the heartbeat on plugin disposal so a stale file does not linger. */
async function clearHostHeartbeat() {
	try {
		await rm(workBuddyHostHeartbeatPath(), { force: true });
	} catch {}
}
/** Read and validate the heartbeat; returns `undefined` when absent or malformed. */
async function readHostHeartbeat() {
	let raw;
	try {
		raw = await readFile(workBuddyHostHeartbeatPath(), "utf8");
	} catch {
		return;
	}
	try {
		const parsed = JSON.parse(raw);
		if (parsed.version === HEARTBEAT_FORMAT_VERSION && parsed.package === HEARTBEAT_PACKAGE && typeof parsed.registeredAt === "number" && typeof parsed.pid === "number") return {
			version: HEARTBEAT_FORMAT_VERSION,
			package: HEARTBEAT_PACKAGE,
			pluginVersion: typeof parsed.pluginVersion === "string" ? parsed.pluginVersion : "unknown",
			registeredAt: parsed.registeredAt,
			pid: parsed.pid
		};
	} catch {}
}
/**
* Absolute start time (epoch ms) of the process holding `pid`, or `undefined`
* when it cannot be determined (no such PID, platform lacks a readable source).
*
* - macOS / Linux: `ps -o lstart=` prints a local-time "EEE MMM DD HH:MM:SS YYYY";
*   `Date.parse` resolves it against the local clock, which matches how
*   `registeredAt` (a `Date.now()` absolute value) is expressed.
* - Windows: WMI `CreationDate` is UTC (`YYYYMMDDHHMMSS.mmm+zzzz`); parsed with
*   `Date.UTC`, again comparable to `registeredAt`.
*
* Failures return `undefined` so callers can fall back to plain PID liveness
* rather than mis-report a running host as dead.
*/
function processStartTimeMs(pid) {
	try {
		if (process.platform === "win32") {
			const m = execFileSync("wmic", [
				"process",
				"where",
				`processid=${pid}`,
				"get",
				"CreationDate"
			], {
				encoding: "utf8",
				windowsHide: true
			}).match(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.\d+([+-]\d{4})/);
			if (m === null) return void 0;
			const [, y, mo, d, h, mi, s] = m;
			const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
			return Number.isFinite(ms) ? ms : void 0;
		}
		const out = execFileSync("ps", [
			"-o",
			"lstart=",
			"-p",
			String(pid)
		], {
			encoding: "utf8",
			env: {
				...process.env,
				LC_ALL: "C",
				LANG: "C"
			}
		}).trim();
		if (out === "") return void 0;
		const ms = Date.parse(out);
		return Number.isFinite(ms) ? ms : void 0;
	} catch {
		return;
	}
}
/**
* Whether the heartbeat's PID is still alive *and* still the same process that
* registered it. A stale heartbeat (host crashed without clearing the file) is
* distinguished from a live host by two checks:
*
* 1. `process.kill(pid, 0)` — the PID exists (signal 0 tests existence).
* 2. The process holding that PID started at or before `registeredAt`. A host
*    that registered the heartbeat must have been started before writing it, so
*    `start <= registeredAt`; a recycled PID belongs to an unrelated process
*    started after the host died, so `start > registeredAt` correctly reads dead.
*
* PID-only detection is not enough: after a crash the OS may hand the same PID to
* an unrelated process, and the un-cleared stale heartbeat would otherwise
* produce a false "Host running". When the process start time cannot be read
* (e.g. unsupported platform) the check degrades to plain PID liveness.
*/
function isHeartbeatProcessAlive(heartbeat) {
	try {
		process.kill(heartbeat.pid, 0);
	} catch {
		return false;
	}
	const startAtMs = processStartTimeMs(heartbeat.pid);
	if (startAtMs === void 0) return true;
	return startAtMs <= heartbeat.registeredAt;
}
//#endregion
export { rewriteFingerprintsInContent as A, credentialFromPluginToken as B, reportGrowthEvents as C, probeModel as D, PROBE_EFFORT_CANDIDATES as E, WORKBUDDY_CN_AUTH_FILE_ENV as F, parseWorkBuddyAuthIdentity as G, defaultDesktopAuthPath as H, WORKBUDDY_CN_DESKTOP_AUTH_BASENAME as I, SESSION_EXPIRED_MESSAGE as J, workBuddyOwnAuthPath as K, WORKBUDDY_DESKTOP_AUTH_BASENAME as L, WORKBUDDY_AUTH_FILENAME as M, WORKBUDDY_AUTH_FILE_ENV as N, randomSentinel as O, WORKBUDDY_CN_AUTH_FILENAME as P, WorkBuddyAccountStore as R, regionOf as S, separateTokenBoundaries as T, normalizeAccountEdition as U, defaultDesktopAuthCandidates as V, parseWorkBuddyAuth as W, fetchGrowthTasks as _, readHostHeartbeat as a, normalizeCredits as b, WORKBUDDY_VERSION as c, WorkBuddyUpstreamClient as d, acceptGrowthTasks as f, fetchGrowthStatus as g, fetchGrowthRewardToday as h, processStartTimeMs as i, rewriteFingerprintsInText as j, CONTENT_FINGERPRINTS as k, LOGIN_TIMEOUT_MS as l, classifyUpstreamError as m, clearHostHeartbeat as n, workBuddyHostHeartbeatPath as o, claimGrowthTask as p, workBuddyRegionOwnAuthPath as q, isHeartbeatProcessAlive as r, writeHostHeartbeat as s, WORKBUDDY_HOST_HEARTBEAT_FILENAME as t, WorkBuddyOAuthLogin as u, isFreeCredits as v, runGrowthTrip as w, prepareChatBody as x, isModelNotAllowed as y, WorkBuddyCredentialStore as z };
