window.__ModuleLoader__.load({
	id: "dsh-workbuddy",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let _deepseek_ai_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		let react_jsx_runtime = require("react/jsx-runtime");
		//#region src/display.ts
		/**
		* Node-free helpers shared by the Host and browser halves.
		*
		* @module dsh-workbuddy/display
		*/
		/**
		* Format an epoch millisecond timestamp the way the WorkBuddy app writes
		* package dates: Beijing wall clock, `YYYY/MM/DD HH:mm:ss`, zero padded, no
		* locale, no AM/PM.
		*
		* It lives here, not in the card, for two reasons: the card cannot be imported
		* by a test (it pulls `@deepseek-ai/dsh-client-ui-primitives`, which resolves
		* only inside DSH), and the offset is a *formatting* choice on top of the
		* parsing choice `parseUpstreamExpiry` already made - same +08:00 the upstream
		* writes its wall clock in.
		*/
		function formatExpiry(value) {
			if (value === void 0) return "";
			const date = new Date(value + 288e5);
			if (Number.isNaN(date.getTime())) return String(value);
			const pad = (part) => String(part).padStart(2, "0");
			return `${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
		}
		/**
		* Days left before a package expires, rounded up so anything still in the
		* future reads as at least one day.
		*
		* `Math.ceil`, not `round` or `floor`: a pack expiring in six hours is "1 day",
		* not "0 days" — rounding would print a package that is still usable as already
		* gone. Zero and below mean expired.
		*/
		function daysUntilExpiry(expiresAt, now = Date.now()) {
			const days = Math.ceil((expiresAt - now) / 864e5);
			return days === 0 ? 0 : days;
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
		/**
		* Failures worth raising outside the card.
		*
		* The card only exists while Settings is open, so an automated check-in that
		* fails overnight is invisible until the user goes looking. Everything read
		* here is token-free status data plus the caller's record of what was already
		* announced, which keeps the decision testable without a browser.
		*/
		function pendingCheckinNotices(regions, announced) {
			const pending = [];
			for (const region of regions) for (const account of region.accounts) {
				const failure = account.checkinError;
				if (failure === void 0) continue;
				if ((announced[account.id] ?? 0) >= failure.at) continue;
				pending.push({
					accountId: account.id,
					region: region.region,
					...account.nickname === void 0 ? {} : { nickname: account.nickname },
					message: failure.message,
					at: failure.at
				});
			}
			return pending;
		}
		/**
		* `HH:MM:SS` left on a trip, clamped at zero.
		*
		* `Math.floor`, not `ceil`: a countdown that reads `00:00:01` while the buddy is
		* already home would be a lie in the other direction. Hours are not wrapped at
		* 24 — a trip longer than a day should read `26:00:00`, not `02:00:00`.
		*/
		function formatCountdown(remainingMs) {
			const total = Math.max(0, Math.floor(remainingMs / 1e3));
			const pad = (part) => String(part).padStart(2, "0");
			return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total % 3600 / 60))}:${pad(total % 60)}`;
		}
		/**
		* Whether the manual check-in button should be dimmed for today.
		*
		* Today's check-in being done is *not* enough on its own: this one click also
		* sends the buddy on its trip and sweeps the growth-center tasks, so a finished
		* check-in alongside anything still claimable must keep the button live. Only
		* when all three are spent is there nothing left to press it for.
		*
		* `tasks` is optional so the two-argument callers (and the older tests) keep
		* their meaning: with no sweep recorded, the task half cannot gate the button.
		*/
		function checkinExhausted(checkin, growth, tasks) {
			if (checkin?.todayCheckedIn !== true) return false;
			if (tasks?.outstanding !== void 0 && tasks.outstanding > 0) return false;
			if (growth === void 0) return true;
			if (growth.state === "arrived") return false;
			return !(growth.state === "idle" && growth.dailyLimitReached !== true);
		}
		function classifyCheckin(result) {
			if (!result.ok) return result.error === void 0 ? { kind: "failed" } : {
				kind: "failed",
				reason: result.error
			};
			const state = result.checkin?.state;
			if (state === "error") return result.checkin?.reason === void 0 ? { kind: "failed" } : {
				kind: "failed",
				reason: result.checkin.reason
			};
			const claimed = result.checkin?.claimed;
			return {
				kind: state === "already-checked-in" ? "already" : "done",
				...claimed === void 0 ? {} : { claimed }
			};
		}
		//#endregion
		//#region src/status-paths.ts
		/**
		* Node-free constants and types shared by the Host and browser halves.
		*
		* @module dsh-workbuddy/status-paths
		*/
		/** Plugin-owned status endpoint consumed by its browser half. */
		const WORKBUDDY_STATUS_PATH = "/plugins/dsh-workbuddy/status";
		/** Header carrying the per-process key on control requests. */
		const WORKBUDDY_CONTROL_KEY_HEADER = "x-workbuddy-control-key";
		/**
		* Plugin-owned control endpoint.
		*
		* Separate from the status route because it accepts writes: the status route's
		* loopback Host/Origin guard protects against a DNS-rebinding *page*, which is
		* not the same as authorizing a state-changing action. This route therefore also
		* requires the in-process key the browser half receives with the status document.
		*/
		const WORKBUDDY_CONTROL_PATH = "/plugins/dsh-workbuddy/control";
		//#endregion
		//#region src/client/WorkBuddyPluginCard.tsx
		/**
		* WorkBuddy status and policy card, contributed to Harness Plugin
		* configuration.
		*
		* The card is the plugin's only interactive surface. It reports the account and
		* remaining credit, starts browser OAuth, and owns the two decisions a user
		* actually makes here: which models the picker may show (the free-only filter),
		* and whether reasoning effort may be probed.
		*
		* Every action goes through the host's control route, which re-validates the
		* loopback origin and the in-process key. The card holds no credential and
		* cannot reach the upstream directly.
		*
		* @module dsh-workbuddy/client/WorkBuddyPluginCard
		*/
		/** How often the card re-reads the status document while it is open. */
		const POLL_INTERVAL_MS$1 = 6e4;
		/** How often the card polls an in-flight browser login. */
		const LOGIN_POLL_INTERVAL_MS = 2e3;
		const cardStyle = {
			overflow: "hidden",
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: 10,
			background: "var(--dsw-alias-bg-module-platform)"
		};
		const headerStyle = {
			boxSizing: "border-box",
			width: "100%",
			display: "flex",
			alignItems: "center",
			justifyContent: "space-between",
			gap: 16,
			border: 0,
			padding: "13px 14px",
			background: "transparent",
			color: "var(--dsw-alias-label-primary)",
			font: "inherit",
			textAlign: "left",
			cursor: "pointer"
		};
		const headTextStyle = {
			display: "flex",
			minWidth: 0,
			flexDirection: "column",
			gap: 3
		};
		const nameStyle = {
			fontSize: 14,
			lineHeight: "20px",
			fontWeight: 600
		};
		const descriptionStyle = {
			fontSize: 13,
			lineHeight: "18px",
			color: "var(--dsw-alias-label-tertiary)"
		};
		const chevronStyle = {
			flex: "none",
			color: "var(--dsw-alias-label-tertiary)",
			transition: "transform 160ms ease"
		};
		/**
		* Official DSH settings-card chevron (`IconChevronDownOutline14`).
		*
		* Inlined so the plugin card does not depend on `dsh-client-ui-primitives`
		* being in the ModuleLoader table. The path is the same 14×14 glyph the
		* built-in PluginCard uses.
		*/
		function ChevronDownOutline14(props) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("svg", {
				width: 14,
				height: 14,
				viewBox: "0 0 14 14",
				fill: "none",
				xmlns: "http://www.w3.org/2000/svg",
				"aria-hidden": "true",
				style: {
					...chevronStyle,
					transform: props.open ? "rotate(180deg)" : "none"
				},
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
					d: "M11.8486 5.5L11.4238 5.92383L8.69727 8.65137C8.44157 8.90706 8.21562 9.13382 8.01172 9.29785C7.79912 9.46883 7.55595 9.61756 7.25 9.66602C7.08435 9.69222 6.91565 9.69222 6.75 9.66602C6.44405 9.61756 6.20088 9.46883 5.98828 9.29785C5.78438 9.13382 5.55843 8.90706 5.30273 8.65137L2.57617 5.92383L2.15137 5.5L3 4.65137L3.42383 5.07617L6.15137 7.80273C6.42595 8.07732 6.59876 8.24849 6.74023 8.3623C6.87291 8.46904 6.92272 8.47813 6.9375 8.48047C6.97895 8.48703 7.02105 8.48703 7.0625 8.48047C7.07728 8.47813 7.12709 8.46904 7.25977 8.3623C7.40124 8.24849 7.57405 8.07732 7.84863 7.80273L10.5762 5.07617L11 4.65137L11.8486 5.5Z",
					fill: "currentColor"
				})
			});
		}
		const cardBodyStyle = {
			borderTop: "1px solid var(--dsw-alias-border-l2)",
			padding: "16px 14px 18px"
		};
		const bodyStyle = {
			margin: 0,
			fontSize: 14,
			lineHeight: "22px",
			color: "var(--dsw-alias-label-secondary)"
		};
		const rowStyle = {
			display: "flex",
			alignItems: "center",
			justifyContent: "space-between",
			flexWrap: "wrap",
			gap: 12
		};
		const statusStyle = {
			display: "flex",
			alignItems: "center",
			gap: 9,
			fontSize: 15,
			fontWeight: 500,
			color: "var(--dsw-alias-label-primary)"
		};
		const buttonStyle = {
			boxSizing: "border-box",
			minHeight: 34,
			padding: "6px 14px",
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: 18,
			background: "var(--dsw-alias-bg-layer-1)",
			color: "var(--dsw-alias-label-primary)",
			font: "inherit",
			fontSize: 14,
			cursor: "pointer"
		};
		/** The manual check-in sits inline beside 自动签到, so it is deliberately small. */
		const checkinButtonStyle = {
			...buttonStyle,
			minHeight: 26,
			padding: "2px 10px",
			fontSize: 12,
			borderRadius: 13
		};
		/** Sits beside the model search field, so it matches that field's height exactly. */
		const toolbarButtonStyle = {
			...buttonStyle,
			minHeight: 30,
			padding: "3px 12px",
			fontSize: 13,
			borderRadius: 6,
			whiteSpace: "nowrap"
		};
		const formControlStyle = {
			accentColor: "var(--dsw-alias-brand-primary, #4b8cff)",
			colorScheme: "dark"
		};
		const numberInputStyle = {
			...formControlStyle,
			boxSizing: "border-box",
			width: 70,
			minHeight: 30,
			padding: "3px 8px",
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: 6,
			background: "var(--dsw-alias-bg-layer-1)",
			color: "var(--dsw-alias-label-primary)",
			font: "inherit",
			appearance: "textfield"
		};
		const radioInputStyle = {
			...formControlStyle,
			flex: "none",
			width: 18,
			height: 18,
			margin: "2px 0 0",
			border: "2px solid var(--dsw-alias-border-l2)",
			borderRadius: "50%",
			background: "transparent",
			appearance: "none",
			cursor: "pointer"
		};
		const accountItemStyle = {
			display: "flex",
			flexDirection: "column",
			gap: 8,
			padding: 10,
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: 8,
			background: "var(--dsw-alias-bg-layer-1)"
		};
		/** The account in use answers "which one am I on?" with an outline, not a chip alone. */
		const accountItemSelectedStyle = {
			borderColor: "var(--dsw-alias-brand-primary)",
			boxShadow: "inset 0 0 0 1px var(--dsw-alias-brand-primary)"
		};
		/** The manual sign-in fallback reads as a link, not a second primary button. */
		const loginLinkStyle = {
			color: "var(--dsw-alias-brand-primary, #4b8cff)",
			textDecoration: "underline",
			wordBreak: "break-all"
		};
		const utilityLinkStyle = {
			...loginLinkStyle,
			fontSize: 12
		};
		const accountMetaStyle = {
			fontSize: 12,
			lineHeight: "18px",
			color: "var(--dsw-alias-label-tertiary)"
		};
		/** A package inside the warning window. Tertiary weight first, not bright. */
		const expiringSoonStyle = {
			fontSize: 12,
			lineHeight: "18px",
			fontWeight: 500,
			color: "var(--dsw-alias-state-warn-primary, #d19100)"
		};
		/** Last day or already gone. Loud enough to notice while scrolling the card. */
		const expiringVerySoonStyle = {
			fontSize: 12,
			lineHeight: "18px",
			fontWeight: 600,
			color: "var(--dsw-alias-state-error-primary)"
		};
		const noteEditorStyle = {
			display: "flex",
			alignItems: "center",
			flexWrap: "wrap",
			gap: 8
		};
		const noteInputStyle = {
			...numberInputStyle,
			flex: "1 1 180px",
			width: 180,
			minWidth: 0
		};
		const connectivityStyle = {
			display: "flex",
			alignItems: "center",
			gap: 6,
			fontSize: 12,
			lineHeight: "18px",
			color: "var(--dsw-alias-label-secondary)"
		};
		/** Left half of the account's action row: the buddy line and today's credit, stacked. */
		const accountTextStyle = {
			display: "flex",
			flexDirection: "column",
			gap: 4,
			minWidth: 0,
			flex: "1 1 auto"
		};
		/** Right half: 立即签到 and 自动签到 share the text's baseline instead of owning a row. */
		const accountActionsStyle = {
			display: "flex",
			alignItems: "center",
			justifyContent: "flex-end",
			gap: 8,
			flexWrap: "wrap",
			marginLeft: "auto"
		};
		/** Holds the two halves; `flex-end` keeps the buttons in the card's bottom-right corner. */
		const accountRowStyle = {
			display: "flex",
			alignItems: "flex-end",
			justifyContent: "space-between",
			gap: 12,
			flexWrap: "wrap",
			width: "100%"
		};
		const errorStyle = {
			...bodyStyle,
			color: "var(--dsw-alias-state-error-primary)"
		};
		const sectionStyle = {
			display: "flex",
			flexDirection: "column",
			gap: 10,
			paddingTop: 16
		};
		const sectionTitleStyle = {
			margin: 0,
			fontSize: 14,
			lineHeight: "20px",
			fontWeight: 600,
			color: "var(--dsw-alias-label-primary)"
		};
		const quotaGroupStyle = {
			display: "flex",
			flexDirection: "column",
			gap: 10
		};
		const quotaLabelStyle = {
			display: "flex",
			justifyContent: "space-between",
			gap: 12,
			fontSize: 13,
			lineHeight: "20px",
			color: "var(--dsw-alias-label-secondary)"
		};
		const modelRowStyle = {
			display: "flex",
			alignItems: "center",
			justifyContent: "space-between",
			gap: 12,
			padding: "6px 0"
		};
		const modelBadgeStyle = {
			display: "flex",
			alignItems: "center",
			gap: 6,
			flexWrap: "wrap"
		};
		const modelRateStyle = {
			fontSize: 12,
			lineHeight: "18px",
			color: "var(--dsw-alias-label-tertiary)"
		};
		/** The import panel: a bordered block inside the account section. */
		const importPanelStyle = {
			display: "flex",
			flexDirection: "column",
			gap: 8,
			padding: 12,
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: 8,
			background: "var(--dsw-alias-bg-layer-1)"
		};
		/** The paste box; monospaced because the content is a JSON document. */
		const importTextareaStyle = {
			boxSizing: "border-box",
			width: "100%",
			minHeight: 96,
			padding: 8,
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: 6,
			background: "var(--dsw-alias-bg-layer-2)",
			color: "var(--dsw-alias-label-primary)",
			fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
			fontSize: 12,
			lineHeight: "18px",
			resize: "vertical"
		};
		const chipStyle = {
			padding: "1px 8px",
			borderRadius: 999,
			fontSize: 11,
			lineHeight: "18px",
			background: "var(--dsw-alias-state-success-subtle, rgba(34, 160, 107, 0.12))",
			color: "var(--dsw-alias-state-success-primary, #22a06b)"
		};
		const mutedChipStyle = {
			padding: "1px 8px",
			borderRadius: 999,
			fontSize: 11,
			lineHeight: "18px",
			background: "var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.06))",
			color: "var(--dsw-alias-label-tertiary)"
		};
		const progressTrackStyle = {
			height: 8,
			overflow: "hidden",
			borderRadius: 999,
			background: "var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.08))"
		};
		const tabBarStyle = {
			display: "flex",
			gap: 4,
			marginTop: 4,
			borderBottom: "1px solid var(--dsw-alias-border-l2)"
		};
		const tabStyle = {
			padding: "6px 12px",
			border: 0,
			borderBottom: "2px solid transparent",
			background: "transparent",
			color: "var(--dsw-alias-label-tertiary)",
			font: "inherit",
			fontSize: 13,
			lineHeight: "20px",
			cursor: "pointer"
		};
		const tabActiveStyle = {
			borderBottom: "2px solid var(--dsw-alias-brand-primary)",
			color: "var(--dsw-alias-label-primary)"
		};
		const SCOPE_OPTIONS = [{
			scope: "free",
			labelKey: "scopeFree",
			hintKey: "scopeFreeHint"
		}, {
			scope: "all",
			labelKey: "scopeAll",
			hintKey: "scopeAllHint"
		}];
		/** Format a credit count without a locale dependency the card cannot assume. */
		function formatCount(value) {
			return value.toLocaleString();
		}
		/** Format an epoch millisecond timestamp for display, degrading to a raw value. */
		function formatTime(value) {
			if (value === void 0) return "";
			try {
				return new Date(value).toLocaleString();
			} catch {
				return String(value);
			}
		}
		/** Format a context window as a compact token count (`1M`, `192K`). */
		function formatContext(tokens) {
			if (tokens >= 1e6) return `${Math.round(tokens / 1e5) / 10}M`;
			if (tokens >= 1e3) return `${Math.round(tokens / 1e3)}K`;
			return String(tokens);
		}
		/** Localize an upstream promotional badge label, with an unknown-badge fallback. */
		function modelBadgeLabel(badge, t) {
			if (badge === "限时免费") return t("freeModel");
			return badge;
		}
		function accountEditionLabel(edition, t) {
			if (edition === "education") return t("editionEducation");
			if (edition === "personal") return t("editionPersonal");
			return t("editionUnknown");
		}
		/** One line describing where the buddy is, or that today's trip is used up. */
		function growthLabel(growth, t) {
			const place = growth.locationName;
			if (growth.state === "arrived") return place === void 0 ? t("growthArrivedNoPlace") : t("growthArrived", { location: place });
			if (growth.state === "traveling") return place === void 0 ? t("growthTravelingNoPlace") : t("growthTraveling", { location: place });
			if (growth.dailyLimitReached !== true) return "";
			return growth.claimedToday === void 0 ? t("growthDoneToday") : t("growthDoneTodayClaimed", { credits: growth.claimedToday });
		}
		/**
		* The buddy's line: where it is, plus the live `旅行倒计时 HH:MM:SS` while it is
		* still travelling.
		*
		* The countdown ticks on its own one-second timer rather than off the status
		* document: the document is only re-read once a minute (and every five minutes
		* host-side), so a countdown driven by it would jump. Nothing is fetched — this
		* is arithmetic on `arriveAt`, which the host already sent.
		*
		* The countdown is part of the same span, not a second line: "正在前往咖啡馆"
		* and its remaining time are one statement about one trip. It is dropped once
		* the time is up, so an arrived buddy never shows a stale `00:00:00`; the host
		* poll swaps the label to "已从…回来" at its own pace.
		*/
		function GrowthLine({ growth, t }) {
			const arriveAt = growth.arriveAt;
			const [now, setNow] = (0, react.useState)(() => Date.now());
			const remaining = arriveAt === void 0 ? 0 : arriveAt - now;
			const running = growth.state === "traveling" && remaining > 0;
			(0, react.useEffect)(() => {
				if (!running) return;
				const timer = setInterval(() => {
					setNow(Date.now());
				}, 1e3);
				return () => {
					clearInterval(timer);
				};
			}, [running]);
			const label = growthLabel(growth, t);
			if (label === "" && !running) return null;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
				style: modelRateStyle,
				children: [label, running ? `${label === "" ? "" : " "}${t("growthCountdown", { time: formatCountdown(remaining) })}` : ""]
			});
		}
		/**
		* POST one control action with the in-process key.
		*
		* The key travels in a header rather than the body so it never lands in a log
		* line that records payloads, and the request carries no credential of its own.
		*/
		async function postControl(key, body) {
			try {
				const response = await fetch(WORKBUDDY_CONTROL_PATH, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						[WORKBUDDY_CONTROL_KEY_HEADER]: key
					},
					body: JSON.stringify(body)
				});
				if (!response.ok) return {
					ok: false,
					error: (await response.text().catch(() => "")).slice(0, 200) || `HTTP ${response.status}`
				};
				const payload = await response.json().catch(() => void 0);
				if (payload !== void 0 && payload.state !== void 0 && ![
					"ok",
					"cleared",
					"updated",
					"up-to-date",
					"available"
				].includes(payload.state)) return {
					ok: false,
					error: payload.reason ?? payload.state
				};
				const checkin = payload?.checkin;
				return {
					ok: true,
					...typeof payload?.authUrl === "string" && payload.authUrl !== "" ? { authUrl: payload.authUrl } : {},
					...payload !== void 0 && "note" in payload ? { note: typeof payload.note === "string" ? payload.note : null } : {},
					...payload?.state === "updated" && typeof payload.version === "string" ? { note: `Updated to ${payload.version}` } : {},
					...payload?.state === "up-to-date" ? { note: "Already up to date." } : {},
					...payload?.state === "available" && typeof payload.version === "string" ? { note: `Update available: ${payload.version}` } : {},
					...checkin === void 0 || typeof checkin.state !== "string" ? {} : { checkin: {
						state: checkin.state,
						...typeof checkin.reason === "string" ? { reason: checkin.reason } : {},
						...typeof checkin.claimed === "number" ? { claimed: checkin.claimed } : {}
					} },
					pending: payload?.pending === true,
					...describeImported(payload?.imported)
				};
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		}
		/**
		* Shape the import result the host returned, dropping anything malformed.
		*
		* Counts are all the card shows, so a partially-trusted payload is fine: an
		* unexpected type is treated as "nothing reported" rather than forwarded into
		* the dialog as a broken object.
		*/
		function describeImported(value) {
			if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
			const wrapped = value;
			const ids = (input) => Array.isArray(input) ? input.filter((item) => typeof item === "string") : [];
			const rejected = Array.isArray(wrapped["rejected"]) ? wrapped["rejected"].flatMap((item) => {
				if (typeof item !== "object" || item === null || Array.isArray(item)) return [];
				const row = item;
				return typeof row["index"] === "number" && typeof row["reason"] === "string" ? [{
					index: row["index"],
					reason: row["reason"]
				}] : [];
			}) : [];
			return { imported: {
				added: ids(wrapped["added"]),
				updated: ids(wrapped["updated"]),
				rejected
			} };
		}
		/**
		* The account-import dialog.
		*
		* Two ways in, because both are real: a file picker for the exported document a
		* user already has, and a paste box for the rows they copied out of one. The
		* document is opaque here — the host parses it — so the dialog only decides when
		* there is something to send and what to report afterwards.
		*/
		function ImportAccountsDialog(props) {
			const { region, t, busy, report, onClose, onSubmit } = props;
			const [text, setText] = (0, react.useState)("");
			const [fileName, setFileName] = (0, react.useState)(void 0);
			const [readError, setReadError] = (0, react.useState)(void 0);
			const pickFile = (0, react.useCallback)(async (file) => {
				if (file === void 0) return;
				setReadError(void 0);
				try {
					const content = await file.text();
					setText(content);
					setFileName(file.name);
				} catch (error) {
					setFileName(void 0);
					setReadError(error instanceof Error ? error.message : String(error));
				}
			}, []);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: importPanelStyle,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						style: bodyStyle,
						children: t("importAccountsHint")
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: rowStyle,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: {
								...buttonStyle,
								display: "inline-flex",
								alignItems: "center",
								cursor: "pointer"
							},
							children: [t("importPickFile"), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
								type: "file",
								accept: ".json,application/json",
								style: { display: "none" },
								onChange: (event) => {
									pickFile(event.currentTarget.files?.[0] ?? void 0);
									event.currentTarget.value = "";
								}
							})]
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: modelRateStyle,
							children: fileName ?? t("importNoFile")
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("textarea", {
						value: text,
						onChange: (event) => {
							setText(event.currentTarget.value);
							setFileName(void 0);
						},
						placeholder: t("importPastePlaceholder"),
						rows: 6,
						spellCheck: false,
						style: importTextareaStyle
					}),
					readError === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						style: errorStyle,
						children: t("importReadFailed", { message: readError })
					}),
					report === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: modelRateStyle,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: t("importDone", {
							added: report.added,
							updated: report.updated
						}) }), report.rejected.length === 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
							style: {
								margin: "4px 0 0 18px",
								padding: 0
							},
							children: report.rejected.map((row) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("li", { children: t("importRejected", {
								index: row.index + 1,
								reason: row.reason
							}) }, `${row.index}:${row.reason}`))
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: rowStyle,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle,
							disabled: busy || text.trim() === "",
							onClick: () => {
								onSubmit(text);
							},
							children: t("importSubmit")
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle,
							onClick: onClose,
							children: t("cancelNote")
						})]
					})
				]
			});
		}
		/** One model row: name, badges, and why it is or is not selectable. */
		function ModelRow(props) {
			const { model, t, disabled, isNew, onToggle } = props;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", {
				style: modelRowStyle,
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						display: "flex",
						minWidth: 0,
						flexDirection: "column",
						gap: 2
					},
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						style: {
							fontSize: 14,
							color: "var(--dsw-alias-label-primary)"
						},
						children: model.name
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
						style: modelRateStyle,
						children: [model.credits === void 0 ? model.id : t("rate", { rate: model.credits }), model.contextWindow === void 0 ? "" : ` · ${t("contextWindow", { tokens: formatContext(model.contextWindow) })}`]
					})]
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: modelBadgeStyle,
					children: [
						(model.badges ?? []).map((badge) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: chipStyle,
							children: modelBadgeLabel(badge, t)
						}, badge)),
						isNew ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: chipStyle,
							children: t("modelNew")
						}) : null,
						model.free === true ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: chipStyle,
							children: t("freeModel")
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: mutedChipStyle,
							children: t("scopePaid")
						}),
						model.selectable === true ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: mutedChipStyle,
							children: t("scopeHidden")
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Switch, {
							checked: model.selectable === true && model.enabled !== false,
							label: t("modelEnabled"),
							disabled: disabled || model.selectable !== true,
							onChange: onToggle
						})
					]
				})]
			});
		}
		/**
		* The plugin card.
		*
		* Everything it renders comes from one status document; the control route is
		* used only to change state, and a successful change triggers a re-read so the
		* card never shows an optimistic value the host did not accept.
		*/
		/**
		* Where a started login is remembered across a page reload.
		*
		* A WebView without multi-window support navigates in place, so tapping the
		* sign-in link unmounts this card while the host keeps its login state for
		* {@link LOGIN_RESUME_TTL_MS}. Remembering the URL lets the remounted card
		* resume polling instead of dropping the token the browser just issued.
		*/
		const LOGIN_RESUME_KEY = "dsh-workbuddy.login";
		const LOGIN_RESUME_TTL_MS = 9e5;
		function WorkBuddyPluginCard(props) {
			const t = props.t ?? ((key) => key);
			const fixedRegion = props.region;
			const [open, setOpen] = (0, react.useState)(false);
			const [tab, setTab] = (0, react.useState)("status");
			const [status, setStatus] = (0, react.useState)(void 0);
			const [loading, setLoading] = (0, react.useState)(false);
			const [busy, setBusy] = (0, react.useState)(false);
			const [error, setError] = (0, react.useState)(void 0);
			const [waitingLogin, setWaitingLogin] = (0, react.useState)(false);
			const [loginUrl, setLoginUrl] = (0, react.useState)(void 0);
			const [loginRegion, setLoginRegion] = (0, react.useState)("global");
			const [regionTab, setRegionTab] = (0, react.useState)("cn");
			const [removeAccountId, setRemoveAccountId] = (0, react.useState)(void 0);
			const [noteAccountId, setNoteAccountId] = (0, react.useState)(void 0);
			const [noteDraft, setNoteDraft] = (0, react.useState)("");
			const [connectivityFeedback, setConnectivityFeedback] = (0, react.useState)({});
			const [checkinFeedback, setCheckinFeedback] = (0, react.useState)({});
			const [modelQuery, setModelQuery] = (0, react.useState)("");
			const [updateState, setUpdateState] = (0, react.useState)(void 0);
			const [updateAvailable, setUpdateAvailable] = (0, react.useState)(false);
			const [updateConfirm, setUpdateConfirm] = (0, react.useState)(false);
			const [resetConfirm, setResetConfirm] = (0, react.useState)(false);
			/** Open state of the import dialog; the document lives in the input element. */
			const [importOpen, setImportOpen] = (0, react.useState)(false);
			/** Result of the last import, shown inside the dialog until it is closed. */
			const [importReport, setImportReport] = (0, react.useState)(void 0);
			const mounted = (0, react.useRef)(true);
			const load = (0, react.useCallback)(async (forceCredits = false) => {
				setLoading(true);
				try {
					const response = await fetch(forceCredits ? `${WORKBUDDY_STATUS_PATH}?refresh=1` : WORKBUDDY_STATUS_PATH, { headers: { "Accept": "application/json" } });
					if (!response.ok) {
						setError(`${t("requestFailed")} (HTTP ${response.status})`);
						return;
					}
					const document = await response.json();
					if (!mounted.current) return;
					setStatus(document);
					setError(document.status === "error" ? document.message : void 0);
				} catch (cause) {
					if (!mounted.current) return;
					setError(cause instanceof Error ? cause.message : String(cause));
				} finally {
					if (mounted.current) setLoading(false);
				}
			}, [t]);
			(0, react.useEffect)(() => {
				mounted.current = true;
				return () => {
					mounted.current = false;
				};
			}, []);
			(0, react.useEffect)(() => {
				load();
				const timer = setInterval(() => {
					load();
				}, POLL_INTERVAL_MS$1);
				return () => {
					clearInterval(timer);
				};
			}, [load]);
			const regionRows = (0, react.useMemo)(() => status !== void 0 && status.status !== "error" ? status.regions ?? [] : [], [status]);
			const cardRegion = fixedRegion ?? regionTab;
			const activeRegion = regionRows.find((region) => region.region === cardRegion);
			const signedInStatus = status?.status === "signed-in" ? status : void 0;
			const signedIn = activeRegion?.signedIn === true;
			const desktopEncryptedFields = activeRegion?.desktopEncryptedFields ?? [];
			const controlKey = status !== void 0 && status.status !== "error" ? status.controlKey : void 0;
			const scope = signedIn ? activeRegion?.scope ?? "free" : "free";
			const probe = signedIn ? activeRegion?.probe : void 0;
			const models = signedIn ? activeRegion?.models ?? [] : [];
			const newModelIds = (0, react.useMemo)(() => new Set(activeRegion?.catalog?.newIds ?? []), [activeRegion?.catalog?.newIds]);
			const priceSource = activeRegion?.priceSource;
			const autoCheckinEnabled = cardRegion === "cn" ? activeRegion?.checkin?.enabled === true : signedInStatus?.autoCheckin === true;
			const visibleModels = (0, react.useMemo)(() => {
				const query = modelQuery.trim().toLowerCase();
				if (query === "") return models;
				return models.filter((model) => model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query));
			}, [models, modelQuery]);
			const toggleable = (0, react.useMemo)(() => {
				const rows = visibleModels.filter((model) => model.selectable === true);
				return {
					ids: rows.map((model) => model.id),
					allOn: rows.length > 0 && rows.every((model) => model.enabled !== false)
				};
			}, [visibleModels]);
			/**
			* Run one control action, then re-read so the card reflects host state only.
			*
			* `applyPatch` turns a successful result into an optimistic document patch —
			* an action that already knows its outcome (a stored note, say) paints it
			* immediately, and the `load()` below then confirms it against host state.
			*/
			const runControl = (0, react.useCallback)(async (body, applyPatch) => {
				if (controlKey === void 0) return {
					ok: false,
					error: t("requestFailed")
				};
				setBusy(true);
				try {
					const result = await postControl(controlKey, body);
					if (result.ok) window.dispatchEvent(new Event("dsh-workbuddy:accounts-changed"));
					if (!result.ok) {
						setError(result.error ?? t("requestFailed"));
						await load();
						return result;
					}
					setError(void 0);
					if (applyPatch !== void 0) setStatus((current) => current === void 0 ? current : applyPatch(result)(current));
					await load();
					return result;
				} finally {
					if (mounted.current) setBusy(false);
				}
			}, [
				controlKey,
				load,
				t
			]);
			/** Paint one account's stored note into the current document, or clear it when null. */
			const withAccountNote = (0, react.useCallback)((region, accountId, note) => (document) => {
				if (document.status !== "signed-in" || document.regions === void 0) return document;
				return {
					...document,
					regions: document.regions.map((item) => item.region === region ? {
						...item,
						accounts: item.accounts.map((account) => {
							if (account.id !== accountId) return account;
							const next = { ...account };
							if (note === null) delete next.note;
							else next.note = note;
							return next;
						})
					} : item)
				};
			}, []);
			/** Stop waiting for a browser login and forget it across reloads. */
			const endLogin = (0, react.useCallback)(() => {
				setWaitingLogin(false);
				setLoginUrl(void 0);
				try {
					window.sessionStorage.removeItem(LOGIN_RESUME_KEY);
				} catch {}
			}, []);
			/**
			* Import every account row in a picked or pasted document.
			*
			* The host owns parsing and validation, so this only moves text and reports
			* what came back. `applyPatch` is deliberately not used: how many rows land is
			* only known after the write, and `load()` below paints the truth.
			*/
			const onImportAccounts = (0, react.useCallback)(async (region, document) => {
				const result = await runControl({
					action: "importAccounts",
					region,
					document
				});
				const imported = result.imported;
				if (!result.ok || imported === void 0) {
					setImportReport({
						added: 0,
						updated: 0,
						rejected: [{
							index: 0,
							reason: result.error ?? t("requestFailed")
						}]
					});
					return;
				}
				setImportReport({
					added: imported.added.length,
					updated: imported.updated.length,
					rejected: [...imported.rejected]
				});
			}, [runControl, t]);
			const onConnect = (0, react.useCallback)(async (region = "global") => {
				if (controlKey === void 0) return;
				setBusy(true);
				setLoginRegion(region);
				try {
					const result = await postControl(controlKey, {
						action: "loginStart",
						region
					});
					if (!result.ok || result.authUrl === void 0) {
						endLogin();
						setError(result.error ?? t("loginFailed", { message: t("requestFailed") }));
						return;
					}
					setError(void 0);
					setLoginUrl(result.authUrl);
					setWaitingLogin(true);
					try {
						window.sessionStorage.setItem(LOGIN_RESUME_KEY, JSON.stringify({
							authUrl: result.authUrl,
							region,
							startedAt: Date.now()
						}));
					} catch {}
				} finally {
					if (mounted.current) setBusy(false);
				}
			}, [
				controlKey,
				t,
				endLogin
			]);
			(0, react.useEffect)(() => {
				let raw = null;
				try {
					raw = window.sessionStorage.getItem(LOGIN_RESUME_KEY);
				} catch {
					return;
				}
				if (raw === null) return;
				let saved;
				try {
					saved = JSON.parse(raw);
				} catch {
					return;
				}
				if (!(typeof saved.startedAt === "number" && Date.now() - saved.startedAt < LOGIN_RESUME_TTL_MS) || typeof saved.authUrl !== "string" || saved.authUrl === "") {
					try {
						window.sessionStorage.removeItem(LOGIN_RESUME_KEY);
					} catch {}
					return;
				}
				setLoginUrl(saved.authUrl);
				setLoginRegion(saved.region === "cn" ? "cn" : "global");
				setWaitingLogin(true);
			}, []);
			(0, react.useEffect)(() => {
				if (!waitingLogin || controlKey === void 0) return;
				const timer = setInterval(() => {
					(async () => {
						const result = await postControl(controlKey, {
							action: "loginPoll",
							region: loginRegion
						});
						if (!result.ok) {
							endLogin();
							setError(t("loginFailed", { message: result.error ?? t("requestFailed") }));
							return;
						}
						if (result.pending === true) return;
						endLogin();
						window.dispatchEvent(new Event("dsh-workbuddy:accounts-changed"));
						await load();
					})();
				}, LOGIN_POLL_INTERVAL_MS);
				return () => {
					clearInterval(timer);
				};
			}, [
				waitingLogin,
				controlKey,
				load,
				loginRegion,
				t,
				endLogin
			]);
			const onScope = (0, react.useCallback)((next) => {
				runControl({
					action: "setScope",
					scope: next,
					region: cardRegion
				});
			}, [runControl, cardRegion]);
			const onProbe = (0, react.useCallback)((model) => {
				runControl({
					action: "probe",
					model
				});
			}, [runControl]);
			const onModelToggle = (0, react.useCallback)((model, enabled) => {
				runControl({
					action: "setModelEnabled",
					model,
					enabled,
					region: cardRegion
				});
			}, [runControl, cardRegion]);
			const onModelsToggle = (0, react.useCallback)((list, enabled) => {
				if (list.length === 0) return;
				runControl({
					action: "setModelsEnabled",
					models: list,
					enabled,
					region: cardRegion
				});
			}, [runControl, cardRegion]);
			const onClearProbe = (0, react.useCallback)(() => {
				runControl({ action: "clearProbe" });
			}, [runControl]);
			const onUpdate = (0, react.useCallback)(async () => {
				setUpdateConfirm(false);
				setUpdateState(t("updating"));
				const result = await runControl({ action: "update" });
				if (!result.ok) setUpdateState(t("updateFailed", { message: result.error ?? t("requestFailed") }));
				else if (result.note !== void 0) setUpdateState(result.note ?? t("updateUpToDate"));
				else setUpdateState(t("updateUpToDate"));
			}, [runControl, t]);
			const onCheckUpdate = (0, react.useCallback)(async () => {
				const result = await runControl({ action: "checkUpdate" });
				if (!result.ok) {
					setUpdateAvailable(false);
					setUpdateState(t("updateFailed", { message: result.error ?? t("requestFailed") }));
					return;
				}
				const available = result.note?.startsWith("Update available: ") === true;
				setUpdateAvailable(available);
				setUpdateState(available ? result.note ?? t("updateUpToDate") : t("updateUpToDate"));
			}, [runControl, t]);
			const onFactoryReset = (0, react.useCallback)(async () => {
				if (!resetConfirm) {
					setResetConfirm(true);
					return;
				}
				setResetConfirm(false);
				if ((await runControl({ action: "factoryReset" })).ok) setUpdateState(t("factoryResetDone"));
			}, [
				resetConfirm,
				runControl,
				t
			]);
			const selectedAccount = activeRegion?.accounts.find((account) => account.selected);
			const credits = selectedAccount?.credits;
			const creditsError = selectedAccount?.creditsError;
			const accountRows = (0, react.useMemo)(() => spendableCreditPackages(credits?.accounts ?? []), [credits]);
			const activeAccounts = activeRegion?.accounts ?? [];
			const displayNickname = selectedAccount?.nickname;
			const displayExpiresAt = selectedAccount?.expiresAt;
			const onSelectAccount = (0, react.useCallback)((region, accountId) => {
				runControl({
					action: "selectAccount",
					region,
					accountId
				});
			}, [runControl]);
			const onConnectivity = (0, react.useCallback)((region, accountId) => {
				const targetId = accountId ?? (region === cardRegion ? activeRegion?.selectedAccountId : void 0);
				if (targetId === void 0) return;
				const key = `${region}:${targetId}`;
				setConnectivityFeedback((previous) => ({
					...previous,
					[key]: { state: "checking" }
				}));
				runControl({
					action: "connectivity",
					region,
					accountId: targetId
				}).then((result) => {
					if (!mounted.current) return;
					setConnectivityFeedback((previous) => ({
						...previous,
						[key]: result.ok ? {
							state: "ok",
							checkedAt: Date.now()
						} : {
							state: "error",
							message: result.error ?? t("requestFailed"),
							checkedAt: Date.now()
						}
					}));
				});
			}, [
				activeRegion?.selectedAccountId,
				cardRegion,
				runControl,
				t
			]);
			/**
			* One manual check-in (which also runs the growth trip, host-side).
			*
			* The card must say something the moment it is clicked, so it paints a
			* `running` row before the round trip and replaces it with the host's own
			* outcome — including the failure reason, which the route nests under an `ok`
			* envelope precisely so it survives this path.
			*/
			const onCheckin = (0, react.useCallback)((region, accountId) => {
				const key = `${region}:${accountId}`;
				setCheckinFeedback((previous) => ({
					...previous,
					[key]: { state: "running" }
				}));
				runControl({
					action: "checkin",
					accountId
				}).then((result) => {
					if (!mounted.current) return;
					const outcome = classifyCheckin(result);
					setCheckinFeedback((previous) => ({
						...previous,
						[key]: outcome.kind === "failed" ? {
							state: "error",
							message: outcome.reason ?? t("requestFailed")
						} : outcome.claimed === void 0 ? {
							state: "ok",
							message: outcome.kind === "already" ? t("alreadyCheckedIn") : t("checkinDone")
						} : {
							state: "ok",
							message: t("growthClaimed", { credits: outcome.claimed })
						}
					}));
				});
			}, [runControl, t]);
			const onRemoveAccount = (0, react.useCallback)((region, accountId) => {
				const key = `${region}:${accountId}`;
				if (removeAccountId !== key) {
					setRemoveAccountId(key);
					return;
				}
				setRemoveAccountId(void 0);
				runControl({
					action: "removeAccount",
					region,
					accountId
				});
			}, [removeAccountId, runControl]);
			const onSaveNote = (0, react.useCallback)((region, accountId) => {
				const key = `${region}:${accountId}`;
				const draft = noteDraft;
				setNoteAccountId(void 0);
				runControl({
					action: "setAccountNote",
					region,
					accountId,
					note: draft
				}, (result) => withAccountNote(region, accountId, result.note ?? null)).then((result) => {
					if (!mounted.current) return;
					if (result.ok) {
						setNoteDraft("");
						return;
					}
					setNoteAccountId(key);
					setNoteDraft(draft);
				});
			}, [
				noteDraft,
				runControl,
				withAccountNote
			]);
			const wasOpen = (0, react.useRef)(false);
			(0, react.useEffect)(() => {
				if (!open || wasOpen.current || controlKey === void 0 || status === void 0 || !signedIn) return;
				wasOpen.current = true;
				const selected = activeRegion?.selectedAccountId;
				onConnectivity(cardRegion, selected);
			}, [
				activeRegion?.selectedAccountId,
				cardRegion,
				controlKey,
				onConnectivity,
				open,
				status
			]);
			(0, react.useEffect)(() => {
				if (!open) wasOpen.current = false;
			}, [open]);
			(0, react.useEffect)(() => {
				if (controlKey !== void 0) onCheckUpdate();
			}, [controlKey, onCheckUpdate]);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: cardStyle,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
						type: "button",
						style: headerStyle,
						"aria-expanded": open,
						onClick: () => {
							setOpen((value) => !value);
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							style: headTextStyle,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: {
									display: "flex",
									alignItems: "center",
									gap: 10
								},
								children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: nameStyle,
									children: fixedRegion === "cn" ? `${t("title")} · ${t("regionCn")}` : fixedRegion === "global" ? `${t("title")} · ${t("regionGlobal")}` : t("title")
								})
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: descriptionStyle,
								children: t("intro")
							})]
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ChevronDownOutline14, { open })]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							display: "flex",
							alignItems: "center",
							justifyContent: "flex-end",
							gap: 8,
							flexWrap: "wrap",
							padding: "0 14px 10px"
						},
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("a", {
								href: "https://github.com/Faide-cyber/dsh-workbuddy",
								target: "_blank",
								rel: "noreferrer",
								style: utilityLinkStyle,
								children: t("projectRepo")
							}),
							updateState === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: modelRateStyle,
								children: updateState
							}),
							updateAvailable ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								style: toolbarButtonStyle,
								disabled: busy,
								onClick: () => {
									setUpdateConfirm(true);
								},
								children: updateState === t("updating") ? t("updating") : t("checkUpdate")
							}) : null,
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								style: toolbarButtonStyle,
								disabled: busy,
								onClick: () => {
									onFactoryReset();
								},
								children: resetConfirm ? t("factoryResetConfirm") : t("factoryReset")
							})
						]
					}),
					updateConfirm ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						role: "dialog",
						"aria-live": "polite",
						style: {
							margin: "0 14px 10px",
							padding: 12,
							border: "1px solid var(--dsw-alias-border-l2)",
							borderRadius: 8,
							background: "var(--dsw-alias-bg-layer-1)"
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							style: bodyStyle,
							children: t("updateConfirm")
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: {
								display: "flex",
								justifyContent: "flex-end",
								gap: 8
							},
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								style: buttonStyle,
								onClick: () => {
									setUpdateConfirm(false);
								},
								children: t("updateConfirmNo")
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								style: buttonStyle,
								disabled: busy,
								onClick: () => {
									onUpdate();
								},
								children: t("updateConfirmYes")
							})]
						})]
					}) : null,
					open ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: cardBodyStyle,
						children: [
							loading && status === void 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								style: bodyStyle,
								children: t("loading")
							}) : null,
							status !== void 0 && status.status !== "error" && !signedIn ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								style: {
									display: "flex",
									flexDirection: "column",
									gap: 10
								},
								children: [
									fixedRegion !== void 0 || regionRows.length === 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
										style: tabBarStyle,
										role: "tablist",
										"aria-label": t("regionGlobal"),
										children: ["cn", "global"].map((region) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
											type: "button",
											role: "tab",
											"aria-selected": cardRegion === region,
											style: cardRegion === region ? {
												...tabStyle,
												...tabActiveStyle
											} : tabStyle,
											onClick: () => {
												setRegionTab(region);
											},
											children: region === "global" ? t("regionGlobal") : t("regionCn")
										}, region))
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										style: rowStyle,
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											style: statusStyle,
											children: waitingLogin ? t("connecting") : t("signedOut")
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
											style: {
												display: "flex",
												gap: 8
											},
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
												type: "button",
												style: buttonStyle,
												onClick: () => {
													load(true);
												},
												disabled: loading,
												children: loading ? t("refreshing") : t("refresh")
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
												type: "button",
												style: buttonStyle,
												onClick: () => {
													onConnect(cardRegion);
												},
												disabled: busy || waitingLogin || controlKey === void 0,
												children: t("connect")
											})]
										})]
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
										style: bodyStyle,
										children: t("signedOutHint")
									}),
									waitingLogin && loginUrl !== void 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
										style: bodyStyle,
										children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("a", {
											href: loginUrl,
											target: "_blank",
											rel: "noreferrer",
											style: loginLinkStyle,
											children: t("loginOpenManually")
										})
									}) : null,
									desktopEncryptedFields.length === 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
										style: bodyStyle,
										children: t("desktopEncryptedHint", { fields: desktopEncryptedFields.join(", ") })
									})
								]
							}) : null,
							status !== void 0 && status.status === "error" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								style: errorStyle,
								children: status.message
							}) : null,
							signedIn ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								style: {
									display: "flex",
									flexDirection: "column"
								},
								children: [
									fixedRegion !== void 0 || regionRows.length === 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
										style: tabBarStyle,
										role: "tablist",
										"aria-label": t("accountsHeading"),
										children: ["cn", "global"].map((region) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
											type: "button",
											role: "tab",
											"aria-selected": cardRegion === region,
											style: cardRegion === region ? {
												...tabStyle,
												...tabActiveStyle
											} : tabStyle,
											onClick: () => {
												setRegionTab(region);
											},
											children: region === "global" ? t("regionGlobal") : t("regionCn")
										}, region))
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
										style: tabBarStyle,
										role: "tablist",
										children: ["status", "models"].map((key) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
											type: "button",
											role: "tab",
											"aria-selected": tab === key,
											style: tab === key ? {
												...tabStyle,
												...tabActiveStyle
											} : tabStyle,
											onClick: () => {
												setTab(key);
											},
											children: key === "status" ? t("tabStatus") : t("tabModels")
										}, key))
									}),
									tab === "status" ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										style: sectionStyle,
										children: [
											regionRows.length === 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
												style: {
													display: "flex",
													flexDirection: "column",
													gap: 10
												},
												children: [
													/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
														style: {
															display: "flex",
															alignItems: "center",
															justifyContent: "space-between",
															gap: 12
														},
														children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h4", {
															style: sectionTitleStyle,
															children: t("accountsHeading")
														}), signedIn && cardRegion === "cn" && activeRegion?.checkin?.supported === true ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
															style: {
																display: "flex",
																alignItems: "center",
																gap: 8
															},
															children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																style: bodyStyle,
																children: t("autoCheckin")
															}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Switch, {
																checked: autoCheckinEnabled,
																label: t("autoCheckin"),
																disabled: busy || controlKey === void 0,
																onChange: (enabled) => {
																	runControl({
																		action: "setAutoCheckin",
																		enabled
																	});
																}
															})]
														}) : null]
													}),
													activeAccounts.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
														style: bodyStyle,
														children: t("noAccounts")
													}) : activeAccounts.map((account) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
														style: account.selected ? {
															...accountItemStyle,
															...accountItemSelectedStyle
														} : accountItemStyle,
														children: [
															/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
																style: rowStyle,
																children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
																	style: statusStyle,
																	children: [
																		/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: account.note ?? account.nickname ?? account.id }),
																		account.note !== void 0 && account.nickname !== void 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																			style: accountMetaStyle,
																			children: account.nickname
																		}) : null,
																		account.selected ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																			style: chipStyle,
																			children: t("selectedAccount")
																		}) : null,
																		cardRegion === "cn" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																			style: account.edition === "education" ? chipStyle : mutedChipStyle,
																			children: accountEditionLabel(account.edition, t)
																		}) : null,
																		account.domain === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																			style: accountMetaStyle,
																			children: account.domain
																		})
																	]
																}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
																	style: {
																		display: "flex",
																		gap: 8,
																		flexWrap: "wrap"
																	},
																	children: [
																		/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
																			type: "button",
																			style: buttonStyle,
																			disabled: busy || account.selected,
																			onClick: () => {
																				onSelectAccount(cardRegion, account.id);
																			},
																			children: t("useAccount")
																		}),
																		/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
																			type: "button",
																			style: buttonStyle,
																			disabled: busy,
																			onClick: () => {
																				setNoteAccountId(noteAccountId === `${cardRegion}:${account.id}` ? void 0 : `${cardRegion}:${account.id}`);
																				setNoteDraft(account.note ?? "");
																			},
																			children: t("editNote")
																		}),
																		activeAccounts.length > 1 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
																			type: "button",
																			style: buttonStyle,
																			disabled: busy,
																			onClick: () => {
																				onRemoveAccount(cardRegion, account.id);
																			},
																			children: removeAccountId === `${cardRegion}:${account.id}` ? t("removeConfirm") : t("removeAccount")
																		}) : null,
																		removeAccountId === `${cardRegion}:${account.id}` ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
																			type: "button",
																			style: buttonStyle,
																			disabled: busy,
																			onClick: () => {
																				setRemoveAccountId(void 0);
																			},
																			children: t("removeCancel")
																		}) : null,
																		/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
																			type: "button",
																			style: buttonStyle,
																			"aria-busy": connectivityFeedback[`${cardRegion}:${account.id}`]?.state === "checking",
																			disabled: busy,
																			onClick: () => {
																				onConnectivity(cardRegion, account.id);
																			},
																			children: connectivityFeedback[`${cardRegion}:${account.id}`]?.state === "checking" ? t("testingConnectivity") : t("testConnectivity")
																		})
																	]
																})]
															}),
															noteAccountId === `${cardRegion}:${account.id}` ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
																style: noteEditorStyle,
																children: [
																	/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
																		type: "text",
																		value: noteDraft,
																		maxLength: 80,
																		placeholder: account.nickname ?? account.id,
																		"aria-label": t("notePlaceholder"),
																		style: noteInputStyle,
																		disabled: busy,
																		onChange: (event) => {
																			setNoteDraft(event.currentTarget.value);
																		},
																		onKeyDown: (event) => {
																			if (event.key === "Enter" && !event.nativeEvent.isComposing) onSaveNote(cardRegion, account.id);
																		}
																	}),
																	/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
																		type: "button",
																		style: buttonStyle,
																		disabled: busy,
																		onClick: () => {
																			onSaveNote(cardRegion, account.id);
																		},
																		children: t("saveNote")
																	}),
																	/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
																		type: "button",
																		style: buttonStyle,
																		disabled: busy,
																		onClick: () => {
																			setNoteAccountId(void 0);
																		},
																		children: t("cancelNote")
																	})
																]
															}) : null,
															account.credits === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																style: modelRateStyle,
																children: t("creditsTotal", { total: formatCount(account.credits.total) })
															}),
															(account.limits?.length ?? 0) === 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
																style: {
																	display: "flex",
																	flexDirection: "column",
																	gap: 4
																},
																children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																	style: accountMetaStyle,
																	children: t("quotaLimitsHeading")
																}), (account.limits ?? []).map((limit) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
																	style: quotaLabelStyle,
																	children: [
																		/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: limit.model }),
																		/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: limit.kind === "daily_model" ? t("quotaDailyShort") : limit.kind === "model_busy" ? t("quotaBusyShort") : limit.kind === "cycle_quota" ? t("quotaCycleShort") : limit.kind === "credits_exhausted" ? t("quotaCreditsShort") : t("quotaUnknownShort") }),
																		/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																			style: accountMetaStyle,
																			children: limit.resetAt === void 0 ? formatTime(limit.observedAt) : `${formatTime(limit.observedAt)} → ${formatTime(limit.resetAt)}`
																		})
																	]
																}, limit.model))]
															}),
															connectivityFeedback[`${cardRegion}:${account.id}`] === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
																role: "status",
																"aria-live": "polite",
																style: {
																	...connectivityStyle,
																	color: connectivityFeedback[`${cardRegion}:${account.id}`].state === "error" ? "var(--dsw-alias-state-error-primary)" : connectivityFeedback[`${cardRegion}:${account.id}`].state === "ok" ? "var(--dsw-alias-state-success-primary)" : "var(--dsw-alias-label-secondary)"
																},
																children: [connectivityFeedback[`${cardRegion}:${account.id}`].state === "checking" ? t("testingConnectivity") : connectivityFeedback[`${cardRegion}:${account.id}`].state === "ok" ? t("connectivityOk") : t("connectivityFailed", { message: connectivityFeedback[`${cardRegion}:${account.id}`].message ?? t("requestFailed") }), connectivityFeedback[`${cardRegion}:${account.id}`].checkedAt === void 0 ? "" : ` · ${t("connectivityCheckedAt", { time: formatTime(connectivityFeedback[`${cardRegion}:${account.id}`].checkedAt) })}`]
															}),
															cardRegion === "cn" && account.edition !== "education" ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
																style: accountRowStyle,
																children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																	style: accountActionsStyle,
																	children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
																		style: {
																			display: "flex",
																			alignItems: "center",
																			gap: 8,
																			fontSize: 13
																		},
																		children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("quotaBackupAccount") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Switch, {
																			checked: account.backup === true,
																			label: t("quotaBackupAccount"),
																			disabled: busy || controlKey === void 0,
																			onChange: (enabled) => {
																				runControl({
																					action: "setAccountBackup",
																					region: cardRegion,
																					accountId: account.id,
																					backup: enabled
																				});
																			}
																		})]
																	})
																})
															}),
															cardRegion === "cn" && account.edition !== "education" ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
																style: accountRowStyle,
																children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
																	style: accountTextStyle,
																	children: [
																		checkinFeedback[`${cardRegion}:${account.id}`] === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																			role: "status",
																			"aria-live": "polite",
																			style: {
																				...modelRateStyle,
																				color: checkinFeedback[`${cardRegion}:${account.id}`].state === "error" ? "var(--dsw-alias-state-error-primary)" : checkinFeedback[`${cardRegion}:${account.id}`].state === "ok" ? "var(--dsw-alias-state-success-primary)" : "var(--dsw-alias-label-secondary)"
																			},
																			children: checkinFeedback[`${cardRegion}:${account.id}`].state === "running" ? t("checkingIn") : checkinFeedback[`${cardRegion}:${account.id}`].state === "error" ? t("checkinFailed", { message: checkinFeedback[`${cardRegion}:${account.id}`].message ?? t("requestFailed") }) : checkinFeedback[`${cardRegion}:${account.id}`].message ?? t("checkinDone")
																		}),
																		account.growth === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(GrowthLine, {
																			growth: account.growth,
																			t
																		}),
																		account.checkin === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
																			style: modelRateStyle,
																			children: [account.checkin.todayCheckedIn === true ? t("todayCreditEarned", { credit: formatCount(account.checkin.todayCredit ?? 0) }) : t("todayCreditPending"), account.checkin.streakDays === void 0 || account.checkin.streakDays <= 1 ? "" : ` · ${t("streakDays", { days: account.checkin.streakDays })}`]
																		})
																	]
																}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
																	style: accountActionsStyle,
																	children: [
																		(() => {
																			const doneForToday = checkinExhausted(account.checkin, account.growth, account.tasks);
																			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																				...doneForToday ? { title: t("checkinAlreadyDone") } : {},
																				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
																					type: "button",
																					style: doneForToday ? {
																						...checkinButtonStyle,
																						opacity: .5,
																						cursor: "default"
																					} : checkinButtonStyle,
																					disabled: busy || controlKey === void 0 || doneForToday,
																					onClick: () => {
																						onCheckin(cardRegion, account.id);
																					},
																					children: t("checkinNow")
																				})
																			});
																		})(),
																		/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
																			style: {
																				display: "flex",
																				alignItems: "center",
																				gap: 8,
																				fontSize: 13
																			},
																			children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("checkinSelected") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Switch, {
																				checked: autoCheckinEnabled && account.checkinEnabled === true,
																				label: t("checkinSelected"),
																				...autoCheckinEnabled ? {} : { title: t("checkinNeedsScript") },
																				disabled: busy || controlKey === void 0 || !autoCheckinEnabled,
																				onChange: (enabled) => {
																					runControl({
																						action: "setCheckinEnabled",
																						accountId: account.id,
																						enabled
																					});
																				}
																			})]
																		}),
																		/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
																			style: {
																				display: "flex",
																				alignItems: "center",
																				gap: 8,
																				fontSize: 13
																			},
																			children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("quotaBackupAccount") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Switch, {
																				checked: account.backup === true,
																				label: t("quotaBackupAccount"),
																				disabled: busy || controlKey === void 0,
																				onChange: (enabled) => {
																					runControl({
																						action: "setAccountBackup",
																						region: cardRegion,
																						accountId: account.id,
																						backup: enabled
																					});
																				}
																			})]
																		})
																	]
																})]
															}) : null
														]
													}, account.id)),
													/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
														style: {
															display: "flex",
															alignItems: "center",
															flexWrap: "wrap",
															gap: 8
														},
														children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
															type: "button",
															style: buttonStyle,
															disabled: busy || controlKey === void 0,
															onClick: () => {
																onConnect(cardRegion);
															},
															children: t("addAccount")
														}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
															type: "button",
															style: buttonStyle,
															disabled: busy || controlKey === void 0,
															onClick: () => {
																setImportReport(void 0);
																setImportOpen(true);
															},
															children: t("importAccounts")
														})]
													}),
													importOpen ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ImportAccountsDialog, {
														region: cardRegion,
														t,
														busy,
														report: importReport,
														onClose: () => {
															setImportOpen(false);
															setImportReport(void 0);
														},
														onSubmit: (document) => {
															onImportAccounts(cardRegion, document);
														}
													}) : null,
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
														style: modelRateStyle,
														children: t("refreshPolicyHint")
													}),
													/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
														style: rowStyle,
														children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
															style: modelRateStyle,
															children: [
																t("activeRefresh"),
																" ",
																/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
																	type: "number",
																	min: 1,
																	defaultValue: signedInStatus?.refreshPolicy?.activeMinutes ?? 15,
																	onBlur: (event) => {
																		runControl({
																			action: "setRefreshPolicy",
																			activeMinutes: Number(event.currentTarget.value),
																			inactiveMinutes: signedInStatus?.refreshPolicy?.inactiveMinutes ?? 60
																		});
																	},
																	style: numberInputStyle
																})
															]
														}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
															style: modelRateStyle,
															children: [
																t("inactiveRefresh"),
																" ",
																/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
																	type: "number",
																	min: 1,
																	defaultValue: signedInStatus?.refreshPolicy?.inactiveMinutes ?? 60,
																	onBlur: (event) => {
																		runControl({
																			action: "setRefreshPolicy",
																			activeMinutes: signedInStatus?.refreshPolicy?.activeMinutes ?? 15,
																			inactiveMinutes: Number(event.currentTarget.value)
																		});
																	},
																	style: numberInputStyle
																})
															]
														})]
													}),
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h4", {
														style: sectionTitleStyle,
														children: t("quotaDisplayHeading")
													}),
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
														style: rowStyle,
														children: [
															"bar",
															"percent",
															"off"
														].map((mode) => {
															const active = (signedInStatus?.quotaDisplay ?? "bar") === mode;
															return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
																style: {
																	...modelRateStyle,
																	display: "flex",
																	alignItems: "center",
																	gap: 6
																},
																children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
																	type: "radio",
																	name: "workbuddy-quota-display",
																	checked: active,
																	disabled: busy || controlKey === void 0,
																	onChange: () => {
																		runControl({
																			action: "setQuotaDisplay",
																			mode
																		});
																	}
																}), t(mode === "bar" ? "quotaDisplayBar" : mode === "percent" ? "quotaDisplayPercent" : "quotaDisplayOff")]
															}, mode);
														})
													}),
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
														style: modelRateStyle,
														children: t("quotaSeamlessHint")
													})
												]
											}),
											/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h4", {
												style: sectionTitleStyle,
												children: t("accountHeading")
											}),
											/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
												style: rowStyle,
												children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
													style: statusStyle,
													children: displayNickname === void 0 ? t("signedInAs", { nickname: "—" }) : t("signedInAs", { nickname: displayNickname })
												}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
													style: {
														display: "flex",
														gap: 8
													},
													children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
														type: "button",
														style: buttonStyle,
														onClick: () => {
															load(true);
														},
														disabled: loading,
														children: loading ? t("refreshing") : t("refresh")
													}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
														type: "button",
														style: buttonStyle,
														onClick: () => {
															runControl({
																action: "logout",
																region: cardRegion
															});
														},
														disabled: busy,
														children: t("signOutAll")
													})]
												})]
											}),
											displayExpiresAt === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
												style: bodyStyle,
												children: t("accessTokenExpires", { time: formatTime(displayExpiresAt) })
											}),
											/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h4", {
												style: sectionTitleStyle,
												children: t("creditsHeading")
											}),
											creditsError === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
												style: errorStyle,
												children: creditsError === "会话已失效，请重新登录（重新登录时不推荐开启VPN，以降低账号被封禁概率）" ? t("creditsSessionExpired") : t("creditsError", { message: creditsError })
											}),
											credits === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
												style: quotaGroupStyle,
												children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
													style: bodyStyle,
													children: t("creditsTotal", { total: formatCount(credits.total) })
												}), accountRows.length === 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
													style: quotaGroupStyle,
													children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
														style: quotaLabelStyle,
														children: t("creditsDetailHeading")
													}), accountRows.map((account, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
														style: {
															display: "flex",
															flexDirection: "column",
															gap: 4
														},
														children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
															style: quotaLabelStyle,
															children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
																style: {
																	display: "flex",
																	alignItems: "baseline",
																	gap: 12,
																	flexWrap: "wrap"
																},
																children: [
																	/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: account.capacityType === 4 ? t("creditBucketPlan") : t("creditBucketBonus") }),
																	account.expiresAt === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																		style: accountMetaStyle,
																		children: t("creditPackageExpires", { time: formatExpiry(account.expiresAt) })
																	}),
																	account.expiresAt === void 0 ? null : (() => {
																		const days = daysUntilExpiry(account.expiresAt);
																		if (days > 7) return null;
																		return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																			style: days <= 0 ? expiringVerySoonStyle : expiringSoonStyle,
																			children: days <= 0 ? t("creditExpired") : t("creditExpiresInDays", { days })
																		});
																	})()
																]
															}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: account.size > 0 ? t("creditUsedOfSize", {
																used: formatCount(account.size - account.remain),
																size: formatCount(account.size)
															}) : t("creditPackageUnknownSize", { remain: formatCount(account.remain) }) })]
														}), account.size > 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
															style: progressTrackStyle,
															children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", { style: {
																width: `${Math.max(0, Math.min(100, Math.round(account.remain / account.size * 100)))}%`,
																height: "100%",
																background: "var(--dsw-alias-brand-primary)"
															} })
														}) : null]
													}, `${account.packageName}-${account.expiresAt ?? "none"}-${index}`))]
												})]
											})
										]
									}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										style: sectionStyle,
										children: [
											/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h4", {
												style: sectionTitleStyle,
												children: t("scopeHeading")
											}),
											/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
												style: {
													display: "flex",
													flexDirection: "column",
													gap: 8
												},
												children: SCOPE_OPTIONS.map((option) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
													style: {
														display: "flex",
														alignItems: "flex-start",
														gap: 10,
														padding: "8px 10px",
														border: "1px solid var(--dsw-alias-border-l2)",
														borderRadius: 8,
														cursor: busy ? "default" : "pointer"
													},
													children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
														type: "radio",
														name: "workbuddy-ai-model-scope",
														checked: scope === option.scope,
														disabled: busy || controlKey === void 0,
														onChange: () => {
															onScope(option.scope);
														},
														style: {
															...radioInputStyle,
															borderColor: scope === option.scope ? "var(--dsw-alias-brand-primary)" : "var(--dsw-alias-border-l2)",
															background: scope === option.scope ? "var(--dsw-alias-brand-primary)" : "transparent",
															boxShadow: scope === option.scope ? "inset 0 0 0 4px var(--dsw-alias-bg-layer-1)" : "none"
														}
													}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
														style: {
															display: "flex",
															flexDirection: "column",
															gap: 2
														},
														children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
															style: {
																fontSize: 14,
																color: "var(--dsw-alias-label-primary)"
															},
															children: [t(option.labelKey), scope === option.scope ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																style: {
																	...mutedChipStyle,
																	marginLeft: 8
																},
																children: t("scopeActive")
															}) : null]
														}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
															style: modelRateStyle,
															children: t(option.hintKey)
														})]
													})]
												}, option.scope))
											}),
											busy ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
												style: bodyStyle,
												children: t("scopeSaving")
											}) : null,
											/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h4", {
												style: sectionTitleStyle,
												children: t("modelsHeading")
											}),
											/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
												style: modelRateStyle,
												children: t("modelsIntro")
											}),
											/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
												style: modelRateStyle,
												children: t("modelsSwitchHint")
											}),
											/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
												style: modelRateStyle,
												children: priceSource === "upstream" ? t("priceSourceUpstream") : ""
											}),
											models.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
												style: bodyStyle,
												children: t("modelsEmpty")
											}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
												style: {
													display: "flex",
													alignItems: "center",
													gap: 8
												},
												children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
													type: "search",
													value: modelQuery,
													placeholder: t("modelSearch"),
													onChange: (event) => {
														setModelQuery(event.target.value);
													},
													style: {
														...numberInputStyle,
														flex: "1 1 auto",
														width: "auto"
													}
												}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
													type: "button",
													style: toolbarButtonStyle,
													disabled: busy || controlKey === void 0 || toggleable.ids.length === 0,
													onClick: () => {
														onModelsToggle(toggleable.ids, !toggleable.allOn);
													},
													children: toggleable.allOn ? t("modelsUnselectAll") : t("modelsSelectAll")
												})]
											}), visibleModels.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
												style: bodyStyle,
												children: t("modelsNoMatch")
											}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
												style: {
													margin: 0,
													padding: 0,
													listStyle: "none"
												},
												children: visibleModels.map((model) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ModelRow, {
													model,
													t,
													disabled: busy || controlKey === void 0,
													isNew: newModelIds.has(model.id),
													onToggle: (enabled) => {
														onModelToggle(model.id, enabled);
													}
												}, model.id))
											})] }),
											probe === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
												style: {
													display: "flex",
													flexDirection: "column",
													gap: 8
												},
												children: [
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h4", {
														style: sectionTitleStyle,
														children: t("probeHeading")
													}),
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
														style: modelRateStyle,
														children: t("probeIntro")
													}),
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
														style: modelRateStyle,
														children: t("probeCandidates", { count: probe.candidates.length })
													}),
													probe.candidates.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
														style: bodyStyle,
														children: t("probeResultEmpty")
													}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
														style: {
															display: "flex",
															flexDirection: "column",
															gap: 6
														},
														children: probe.candidates.map((id) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
															style: rowStyle,
															children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
																style: bodyStyle,
																children: id
															}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
																type: "button",
																style: buttonStyle,
																disabled: busy || probe.running,
																onClick: () => {
																	onProbe(id);
																},
																children: probe.running ? t("probeRunning", { model: id }) : t("probeStart")
															})]
														}, id))
													}),
													probe.results.length === 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
														style: {
															display: "flex",
															flexDirection: "column",
															gap: 4
														},
														children: [probe.results.map((result) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
															style: modelRateStyle,
															children: [result.validation === "validating" ? t("probeResultVerified", { levels: result.efforts.join(", ") || t("probeResultNoLevels") }) : result.validation === "non-validating" ? t("probeResultNotValidating") : t("probeResultUnknown"), ` · ${t("probeResultAt", { time: formatTime(result.probedAt) })}`]
														}, result.id)), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
															type: "button",
															style: buttonStyle,
															disabled: busy,
															onClick: onClearProbe,
															children: t("probeClear")
														})]
													})
												]
											})
										]
									}),
									error === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
										style: {
											...errorStyle,
											paddingTop: 12
										},
										children: error
									})
								]
							}) : null
						]
					}) : null
				]
			});
		}
		//#endregion
		//#region src/client/checkin-notice.ts
		/**
		* Browser half: announce a failed check-in outside the Settings card.
		*
		* The card only renders while Settings is open, so an automated check-in that
		* failed overnight is invisible until the user goes looking. This watcher polls
		* the same token-free status document the card reads and raises one system
		* notification per failure, using the failure's own timestamp as the dedupe key
		* so a reload cannot re-announce yesterday's error.
		*
		* @module dsh-workbuddy/client/checkin-notice
		*/
		/** Storage key holding the last announced failure timestamp per account. */
		const STORAGE_KEY = "dsh-workbuddy.checkin-notice";
		/**
		* Same cadence as the host's background tick. Polling the status route is
		* cheap (its credit reads are TTL-cached) and keeps the watcher free of any
		* new host-side channel.
		*/
		const POLL_INTERVAL_MS = 3e5;
		function readAnnounced() {
			try {
				const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
				if (raw === null || raw === void 0 || raw === "") return {};
				const parsed = JSON.parse(raw);
				if (parsed === null || typeof parsed !== "object") return {};
				const announced = {};
				for (const [accountId, at] of Object.entries(parsed)) if (typeof at === "number" && Number.isFinite(at)) announced[accountId] = at;
				return announced;
			} catch {
				return {};
			}
		}
		function writeAnnounced(announced) {
			try {
				globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(announced));
			} catch {}
		}
		/**
		* Start the watcher.
		*
		* @param copy - localized strings; `title` names the plugin so a notification
		*   arriving hours later still says what it is about.
		* @returns a disposer that stops the timer.
		*/
		function startCheckinNotifier(copy) {
			const notifications = globalThis.Notification;
			if (notifications === void 0) {
				console.warn(`[dsh-workbuddy] ${copy.unsupported}`);
				return () => {};
			}
			let stopped = false;
			const tick = async () => {
				if (stopped) return;
				try {
					const response = await fetch(WORKBUDDY_STATUS_PATH, { headers: { "Accept": "application/json" } });
					if (!response.ok) return;
					const document = await response.json();
					if (stopped || document.status === "error") return;
					const announced = readAnnounced();
					const pending = pendingCheckinNotices(document.regions ?? [], announced);
					if (pending.length === 0) return;
					if (notifications.permission === "denied") return;
					const permission = notifications.permission === "granted" ? "granted" : await notifications.requestPermission();
					if (stopped || permission !== "granted") return;
					for (const notice of pending) {
						const body = copy.failed.replace("{message}", notice.message);
						new notifications(copy.title, {
							body: notice.nickname === void 0 ? body : `${notice.nickname} · ${body}`,
							tag: `dsh-workbuddy-checkin-${notice.accountId}`
						});
						announced[notice.accountId] = notice.at;
					}
					writeAnnounced(announced);
				} catch {}
			};
			tick();
			const timer = setInterval(() => {
				tick();
			}, POLL_INTERVAL_MS);
			return () => {
				stopped = true;
				clearInterval(timer);
			};
		}
		//#endregion
		//#region src/client/locales.ts
		/**
		* Plugin-card copy, registered under the `settings.workbuddy-ai` locale namespace.
		*
		* @module dsh-workbuddy/client/locales
		*/
		const en = {
			nav: "WorkBuddy",
			quotaUnavailable: "Credits unavailable",
			quotaLoading: "Reading credits…",
			quotaUnlimited: "Unlimited credits",
			quotaRemaining: "{credits} credits left",
			quotaDetails: "WorkBuddy credit details",
			quotaTotal: "Credits",
			quotaExpiresAt: "Expires {time}",
			quotaDailyShort: "Daily limit",
			quotaBusyShort: "Model busy",
			quotaCycleShort: "Period quota",
			quotaCreditsShort: "Credits out",
			quotaUnknownShort: "Refused",
			quotaRetryAt: "Suggested retry: {time}",
			quotaSettings: "WorkBuddy settings",
			quotaSwitchAccount: "Switch account",
			quotaNoOtherAccount: "No other account is signed in here.",
			quotaNoBackup: "No account has “Backup account” on, so auto-switch cannot fire.",
			quotaSwitchFailed: "Could not switch: {message}",
			quotaAutoSwitch: "Auto-switch",
			quotaAutoSwitchHint: "Applies to a daily model limit, a busy model, or credits running out. A switch only affects the next request.",
			quotaAutoSwitched: "Switched to {account} after {model} was limited.",
			quotaCurrent: "Current",
			quotaBackupAccount: "Backup account",
			quotaTodayRatio: "Remaining {remaining} / total {total}",
			quotaTodaySinceObservation: "Total counts from first observation today",
			quotaResetCountdown: "Resets in {time}",
			quotaDisplayHeading: "Composer quota",
			quotaDisplayOff: "Off",
			quotaDisplayPercent: "Percent",
			quotaDisplayBar: "Progress bar",
			quotaSeamlessHint: "When a model is refused, the same request retries on a whitelisted backup account before any error appears.",
			quotaLimitsHeading: "Model limits",
			title: "DSH WorkBuddy",
			intro: "Use WorkBuddy (domestic or international) models in DSH — sign in through the website; free models by default.",
			expand: "Expand",
			collapse: "Collapse",
			loading: "Loading account…",
			signedOut: "Not signed in",
			signedOutHint: "Click Connect to sign in through the WorkBuddy website.",
			desktopEncryptedHint: "The desktop app has this region signed in, but it stores {fields} in $wbEncrypted envelopes whose key lives only in the desktop process. Click Connect to sign in here instead.",
			signedInAs: "Signed in as {nickname}",
			accessTokenExpires: "Access token expires {time} (refresh is automatic)",
			refresh: "Refresh",
			refreshing: "Refreshing…",
			projectRepo: "GitHub repository",
			checkUpdate: "Check for updates",
			updating: "Updating…",
			updateReady: "Updated to {version}; restart DSH to apply it.",
			updateUpToDate: "Already up to date.",
			updateFailed: "Update failed: {message}",
			updateConfirm: "A newer version is available. Download and replace the current plugin now?",
			updateConfirmYes: "Update now",
			updateConfirmNo: "Cancel",
			factoryReset: "Restore factory settings",
			factoryResetConfirm: "This removes WorkBuddy accounts, settings, model cache, and local catalog snapshots. Continue?",
			factoryResetDone: "WorkBuddy settings restored.",
			connect: "Connect",
			addAccount: "Add account",
			importAccounts: "Import accounts",
			importAccountsHint: "Pick a JSON file or paste its contents. Rows in the plugin's account document, a bare array of {uid, access_token, refresh_token}, a single credential object, or a captured desktop profile with account and auth sections are all accepted.",
			importPickFile: "Choose file…",
			importNoFile: "No file chosen",
			importPastePlaceholder: "Paste the JSON document here",
			importSubmit: "Import",
			importDone: "Imported: {added} added, {updated} refreshed.",
			importRejected: "Row {index}: {reason}",
			importReadFailed: "Could not read the file: {message}",
			signOutAll: "Sign out all accounts",
			removeAccount: "Remove",
			removeConfirm: "Remove this account?",
			removeCancel: "Keep account",
			editNote: "Edit name",
			saveNote: "Save name",
			cancelNote: "Cancel",
			notePlaceholder: "Account name",
			connecting: "Waiting for browser login…",
			loginOpenManually: "Browser did not open? Open the sign-in page",
			disconnect: "Disconnect",
			loginFailed: "Sign-in failed: {message}",
			requestFailed: "Request failed",
			regionGlobal: "International",
			regionCn: "Domestic",
			tabLabelGlobal: "WorkBuddy · International",
			tabLabelCn: "WorkBuddy · Domestic",
			accountsHeading: "Accounts",
			noAccounts: "No accounts yet — click Add account.",
			useAccount: "Switch to this account",
			selectedAccount: "Current",
			editionPersonal: "Personal",
			editionEducation: "Education",
			editionUnknown: "Unknown edition",
			testConnectivity: "Test connectivity",
			testingConnectivity: "Testing…",
			connectivityOk: "Connection OK",
			connectivityFailed: "Connection failed: {message}",
			connectivityCheckedAt: "Checked {time}",
			autoCheckin: "Check-in script",
			checkinSelected: "Auto check-in",
			todayCreditEarned: "Earned {credit} today",
			todayCreditPending: "No credit yet today",
			streakDays: "{days}-day streak",
			growthTraveling: "Traveling to {location}",
			growthTravelingNoPlace: "Traveling",
			growthArrived: "Back from {location}",
			growthArrivedNoPlace: "Back",
			growthDoneToday: "Today's trip is done",
			growthDoneTodayClaimed: "Today's trip is done · {credits} credits earned",
			growthClaimed: "Claimed {credits} credits today",
			growthCountdown: "Trip returns in {time}",
			checkinNow: "Claim daily rewards",
			checkinAlreadyDone: "Already done for today — nothing left to claim",
			checkingIn: "Checking in…",
			checkinDone: "Checked in",
			alreadyCheckedIn: "Already checked in",
			checkinFailed: "Check-in failed: {message}",
			checkinFailedNotice: "WorkBuddy check-in failed",
			notificationUnsupported: "This browser has no notification channel; failures stay on the card.",
			checkinUnsupported: "Not available internationally",
			activeRefresh: "Current account minutes",
			inactiveRefresh: "Other account minutes",
			refreshPolicyHint: "Only status and credit requests run in the background; model probes never do.",
			tabStatus: "Status",
			tabModels: "Models",
			accountHeading: "Account",
			creditsHeading: "Remaining credit",
			creditsTotal: "Remaining: {total}",
			creditsDetailHeading: "By type",
			creditUsedOfSize: "Used {used} / {size}",
			creditBucketPlan: "Plan credit",
			creditBucketBonus: "Bonus credit",
			creditPackageUnknownSize: "{remain} remaining",
			creditPackageExpires: "Expires {time}",
			creditExpiresInDays: "{days} days left",
			creditExpired: "Expired",
			checkinNeedsScript: "Turn on the check-in script first",
			creditsError: "Credit unavailable: {message}",
			creditsSessionExpired: "Session expired. Sign in again in the WorkBuddy app (do not turn on a VPN while signing in - it raises the chance of the account being banned).",
			scopeHeading: "Model scope",
			scopeFree: "Free models only",
			scopeFreeHint: "List only models the selected region marks x0.00. Nothing here can spend credit.",
			scopeAll: "All models",
			scopeAllHint: "Also list paid models. Selecting one spends real credit at the rate shown next to its name.",
			scopeSaving: "Applying…",
			scopeFailed: "Could not change the model scope: {message}",
			scopeActive: "Active",
			scopePaid: "Paid",
			scopeHidden: "Hidden by the free-only filter",
			modelNew: "New",
			modelsHeading: "Models",
			modelsIntro: "Rates come from the selected region’s WorkBuddy catalog; domestic and international prices are independent.",
			modelsSwitchHint: "Switches control the model picker list only; an already-selected model keeps working. New models show by default.",
			modelEnabled: "List in the model picker",
			modelsEmpty: "No models are available right now.",
			modelSearch: "Search models",
			modelsSelectAll: "Select all",
			modelsUnselectAll: "Unselect all",
			modelsNoMatch: "No model matches the search.",
			freeModel: "Free",
			rate: "{rate} credits per message",
			contextWindow: "Context {tokens}",
			priceSourceUpstream: "Prices from the selected region’s live model catalog",
			probeHeading: "Reasoning effort detection",
			probeIntro: "Some models reason but declare no selectable effort levels. Detecting which levels a model accepts sends a few real requests that may consume credit.",
			probeConsent: "Authorize detection",
			probeConsentHint: "Each detection sends test requests to one model to confirm its available reasoning levels, and may consume a small amount of credit.",
			probeLabel: "Reasoning levels",
			probeStart: "Detect",
			probeRedetect: "Detect again",
			probeRunning: "Detecting {model}…",
			probeClear: "Clear detected results",
			probeCandidates: "Detectable models: {count}",
			probeConfirmBody: "Send test requests to {model} to confirm its available reasoning levels. May consume a small amount of credit.",
			probeConfirmAction: "Confirm",
			cancel: "Cancel",
			probeResultVerified: "Verified levels: {levels}",
			probeResultNotValidating: "This model does not check the effort parameter",
			probeResultUnknown: "Detection did not complete",
			probeResultAt: "Detected {time}",
			probeResultEmpty: "No detectable models right now.",
			probeResultNoLevels: "No tested levels were accepted.",
			probeFailed: "Detection failed: {message}"
		};
		const zh = {
			nav: "WorkBuddy",
			quotaUnavailable: "额度暂不可用",
			quotaLoading: "正在读取额度…",
			quotaUnlimited: "积分不限额",
			quotaRemaining: "剩余 {credits} 积分",
			quotaDetails: "WorkBuddy 额度明细",
			quotaTotal: "积分",
			quotaExpiresAt: "{time} 到期",
			quotaDailyShort: "每日限额",
			quotaBusyShort: "模型繁忙",
			quotaCycleShort: "周期额度",
			quotaCreditsShort: "积分耗尽",
			quotaUnknownShort: "被拒绝",
			quotaRetryAt: "建议 {time} 后重试",
			quotaSettings: "WorkBuddy 设置",
			quotaSwitchAccount: "切换账号",
			quotaNoOtherAccount: "该区域没有其他已登录账号。",
			quotaNoBackup: "还没有任何账号开启「备选账号」，自动切换不会生效。",
			quotaSwitchFailed: "切换失败：{message}",
			quotaAutoSwitch: "限额时自动切换",
			quotaAutoSwitchHint: "每日限额、模型繁忙或积分耗尽时，自动切到已开启「备选账号」且仍有额度的账号；只影响后续请求。",
			quotaAutoSwitched: "因 {model} 限额，已切换到 {account}。",
			quotaCurrent: "当前",
			quotaBackupAccount: "备选账号",
			quotaTodayRatio: "剩余 {remaining} / 总量 {total}",
			quotaTodaySinceObservation: "总量从今日首次观测起算",
			quotaResetCountdown: "{time} 后恢复",
			quotaDisplayHeading: "输入框额度显示",
			quotaDisplayOff: "关闭",
			quotaDisplayPercent: "百分比",
			quotaDisplayBar: "进度条",
			quotaSeamlessHint: "模型被拒时先在同一请求内换到已开启「备选账号」的可用账号重试，全部失败才报错。",
			quotaLimitsHeading: "模型限额",
			title: "DSH WorkBuddy",
			intro: "在 DSH 中使用 WorkBuddy（国内版/国际版）模型，通过网站登录，默认只列出免费模型。",
			expand: "展开",
			collapse: "收起",
			loading: "正在读取账号…",
			signedOut: "未登录",
			signedOutHint: "点击「连接」通过 WorkBuddy 网站登录。",
			desktopEncryptedHint: "桌面端在该区域是已登录状态，但 {fields} 存在 $wbEncrypted 信封里，密钥只在桌面端进程内。请点「连接」在这里登录。",
			signedInAs: "已登录：{nickname}",
			accessTokenExpires: "访问令牌 {time} 过期（自动续期）",
			refresh: "刷新",
			refreshing: "正在刷新…",
			projectRepo: "GitHub 仓库",
			checkUpdate: "检查更新",
			updating: "更新中…",
			updateReady: "已更新到 {version}，重启 DSH 后生效。",
			updateUpToDate: "当前已是最新版本。",
			updateFailed: "更新失败：{message}",
			updateConfirm: "检测到新版本，立即下载并替换当前插件吗？",
			updateConfirmYes: "立即更新",
			updateConfirmNo: "取消",
			factoryReset: "恢复出厂设置",
			factoryResetConfirm: "将删除 WorkBuddy 账号、设置、模型缓存和本地目录快照，继续吗？",
			factoryResetDone: "WorkBuddy 设置已恢复。",
			connect: "连接",
			addAccount: "添加账号",
			importAccounts: "导入账号",
			importAccountsHint: "选择一个 JSON 文件，或直接把内容粘贴进来。插件的账号文档、{uid, access_token, refresh_token} 组成的数组、单个凭据对象，以及带 account 与 auth 分区的桌面端导出文件都支持。",
			importPickFile: "选择文件…",
			importNoFile: "未选择文件",
			importPastePlaceholder: "把 JSON 文档粘贴到这里",
			importSubmit: "导入",
			importDone: "已导入：新增 {added} 个，更新 {updated} 个。",
			importRejected: "第 {index} 行：{reason}",
			importReadFailed: "读取文件失败：{message}",
			signOutAll: "退出全部账号",
			removeAccount: "移除",
			removeConfirm: "确认移除？",
			removeCancel: "保留账号",
			editNote: "编辑名称",
			saveNote: "保存名称",
			cancelNote: "取消",
			notePlaceholder: "账户名称",
			connecting: "正在等待浏览器登录…",
			loginOpenManually: "浏览器没有打开？点这里打开登录页",
			disconnect: "断开",
			loginFailed: "登录失败：{message}",
			requestFailed: "请求失败",
			regionGlobal: "国际版",
			regionCn: "国内版",
			tabLabelGlobal: "WorkBuddy · 国际",
			tabLabelCn: "WorkBuddy · 国内",
			accountsHeading: "账号",
			noAccounts: "暂无账号，请点击「添加账号」。",
			useAccount: "切换到此账号",
			selectedAccount: "当前使用",
			editionPersonal: "个人版",
			editionEducation: "教育公益版",
			editionUnknown: "身份未知",
			testConnectivity: "测试连通性",
			testingConnectivity: "正在测试…",
			connectivityOk: "连接正常",
			connectivityFailed: "连接失败：{message}",
			connectivityCheckedAt: "已检测 {time}",
			autoCheckin: "开启签到脚本",
			checkinSelected: "自动签到",
			todayCreditEarned: "今日已获得 {credit} 积分",
			todayCreditPending: "今日尚未获得积分",
			streakDays: "连登 {days} 天",
			growthTraveling: "正在前往{location}",
			growthTravelingNoPlace: "旅行中",
			growthArrived: "已从{location}回来",
			growthArrivedNoPlace: "旅行归来",
			growthDoneToday: "今日旅行已完成",
			growthDoneTodayClaimed: "今日旅行已完成 获得{credits}积分",
			growthClaimed: "今日共领取 {credits} 积分",
			growthCountdown: "旅行倒计时 {time}",
			checkinNow: "一键领取",
			checkinAlreadyDone: "今日已全部领完，无需再领",
			checkingIn: "正在签到…",
			checkinDone: "已签到",
			alreadyCheckedIn: "今天已签到",
			checkinFailed: "签到失败：{message}",
			checkinFailedNotice: "WorkBuddy 签到失败",
			notificationUnsupported: "当前浏览器没有通知通道，失败结果仍会在卡片上显示。",
			checkinUnsupported: "国际版不支持",
			activeRefresh: "当前账号分钟数",
			inactiveRefresh: "其他账号分钟数",
			refreshPolicyHint: "后台只请求状态和余额；不会自动发起模型探测。",
			tabStatus: "状态",
			tabModels: "模型",
			accountHeading: "账号",
			creditsHeading: "剩余积分",
			creditsTotal: "剩余积分：{total}",
			creditsDetailHeading: "按类型",
			creditUsedOfSize: "已使用 {used} / {size}",
			creditBucketPlan: "套餐基础积分",
			creditBucketBonus: "平台奖励积分",
			creditPackageUnknownSize: "剩余 {remain}",
			creditPackageExpires: "到期时间：{time}",
			creditExpiresInDays: "剩余 {days} 天失效",
			creditExpired: "已失效",
			checkinNeedsScript: "请先开启签到脚本",
			creditsError: "积分查询失败：{message}",
			creditsSessionExpired: "会话已失效，请重新登录（重新登录时不推荐开启VPN，以降低账号被封禁概率）",
			scopeHeading: "模型范围",
			scopeFree: "仅免费模型",
			scopeFreeHint: "只列出当前区域标记为 x0.00 的模型，不会产生任何扣费。",
			scopeAll: "全部模型",
			scopeAllHint: "同时列出付费模型。选用付费模型会按名称后标注的倍率真实扣费。",
			scopeSaving: "正在应用…",
			scopeFailed: "切换模型范围失败：{message}",
			scopeActive: "当前生效",
			scopePaid: "付费",
			scopeHidden: "被「仅免费」过滤",
			modelNew: "新增",
			modelsHeading: "模型",
			modelsIntro: "倍率来自当前区域的 WorkBuddy 模型目录；国内版与国际版价格彼此独立。",
			modelsSwitchHint: "开关只控制模型选择器里的列表，不影响已选模型与模型请求。新模型默认显示。",
			modelEnabled: "在选择器中列出",
			modelsEmpty: "当前没有可用模型。",
			modelSearch: "搜索模型",
			modelsSelectAll: "全选",
			modelsUnselectAll: "取消全选",
			modelsNoMatch: "没有匹配的模型。",
			freeModel: "免费",
			rate: "{rate} 积分/次",
			contextWindow: "上下文 {tokens}",
			priceSourceUpstream: "价格来自当前区域的实时模型目录",
			probeHeading: "推理档位检测",
			probeIntro: "部分模型具备思考能力，但没有声明可选档位。检测会发送少量真实请求，可能消耗积分。",
			probeConsent: "授权检测",
			probeConsentHint: "每次检测会向该模型发送探测请求，以确认可用推理档位，可能消耗少量积分。",
			probeLabel: "推理等级",
			probeStart: "开始检测",
			probeRedetect: "重新检测",
			probeRunning: "正在检测 {model}…",
			probeClear: "清除已探测结果",
			probeCandidates: "可检测模型：{count} 个",
			probeConfirmBody: "向 {model} 发送探测请求，以确认可用推理档位。可能消耗少量积分。",
			probeConfirmAction: "确认检测",
			cancel: "取消",
			probeResultVerified: "已验证接受的档位：{levels}",
			probeResultNotValidating: "该模型不校验该参数",
			probeResultUnknown: "检测未完成",
			probeResultAt: "检测于 {time}",
			probeResultEmpty: "当前没有可检测的模型。",
			probeResultNoLevels: "本次测试的档位均未被接受。",
			probeFailed: "检测失败：{message}"
		};
		//#endregion
		//#region src/client/settings-navigation.ts
		const MAX_ATTEMPTS = 40;
		const INTERVAL_MS = 50;
		/**
		* @returns false when the sidebar has no Settings trigger at all, so the caller
		* can fall back instead of silently doing nothing.
		*/
		function openSettingsSection(options) {
			const { lookups, navLabel, clock } = options;
			const trigger = lookups.trigger();
			if (trigger === void 0) return false;
			trigger.click();
			let menuOpened = false;
			let seen = 0;
			const handle = clock.schedule(() => {
				seen += 1;
				const row = lookups.panelRows().find((candidate) => candidate.label === navLabel);
				if (row !== void 0) {
					clock.cancel(handle);
					row.click();
					return;
				}
				if (!menuOpened && trigger.expanded === true) {
					const entry = lookups.menuEntry();
					if (entry !== void 0) {
						menuOpened = true;
						entry.click();
					}
				}
				if (seen >= (options.attempts ?? MAX_ATTEMPTS)) clock.cancel(handle);
			}, options.intervalMs ?? INTERVAL_MS);
			return true;
		}
		//#endregion
		//#region src/client/ComposerQuota.tsx
		/**
		* Composer quota control: one compact pill beside the submit action plus a
		* popover with the selected account's real credit rows.
		*
		* Two rules shape the UI. Nothing is invented: a progress bar appears only for
		* a pack whose upstream `size` is a usable denominator, and a limit row appears
		* only for an observed upstream answer. Every row stays on one line, so a
		* timestamp never wraps and pushes the panel taller.
		*
		* @module dsh-workbuddy/client/ComposerQuota
		*/
		const STYLE_ID = "dsh-workbuddy-quota-style";
		const STYLE = `
.dsh-workbuddy-quota{display:inline-flex;align-items:center;gap:9px;flex:0 0 auto;height:28px;box-sizing:border-box;padding:0 5px;border:0;border-radius:6px;background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;line-height:20px;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap}
.dsh-workbuddy-quota:hover,.dsh-workbuddy-quota[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-workbuddy-quota-window{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:min(380px,55vw)}

.dsh-workbuddy-quota-bar{display:block;width:40px;height:4px;border:0;border-radius:999px;overflow:hidden;background:var(--dsw-alias-border-l3);accent-color:var(--dsw-alias-label-secondary);-webkit-appearance:none;appearance:none}
.dsh-workbuddy-quota-bar::-webkit-progress-bar{background:var(--dsw-alias-border-l3);border-radius:999px}
.dsh-workbuddy-quota-bar::-webkit-progress-value{background:var(--dsw-alias-label-secondary);border-radius:999px}
.dsh-workbuddy-quota-bar::-moz-progress-bar{background:var(--dsw-alias-label-secondary);border-radius:999px}
.dsh-workbuddy-quota-count{display:flex;align-items:center;gap:8px;margin-top:5px;padding-top:5px;border-top:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-workbuddy-quota-count progress{flex:none}
.dsh-workbuddy-quota-pct{font-variant-numeric:tabular-nums}
.dsh-workbuddy-quota-popover{position:fixed;z-index:1000;width:min(320px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;box-sizing:border-box;padding:8px 10px;margin:0;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 4px 16px #0002;font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;outline:none}
.dsh-workbuddy-quota-row{display:flex;align-items:center;gap:10px;white-space:nowrap}
.dsh-workbuddy-quota-row+.dsh-workbuddy-quota-row{margin-top:5px;padding-top:5px;border-top:1px solid var(--dsw-alias-border-l2)}
.dsh-workbuddy-quota-row strong{font-weight:500}
.dsh-workbuddy-quota-time{color:var(--dsw-alias-label-tertiary)}
.dsh-workbuddy-quota-link{display:block;width:100%;margin-top:8px;padding:8px 0 0;border:0;border-top:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-link,var(--dsw-alias-label-primary));font:inherit;text-align:start;cursor:pointer}
.dsh-workbuddy-quota-link:hover{text-decoration:underline}
.dsh-workbuddy-quota-link:focus-visible{outline:2px solid var(--dsw-alias-border-l3);outline-offset:3px;border-radius:2px}
.dsh-workbuddy-quota-actions{display:flex;align-items:center;gap:4px;margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l2)}
.dsh-workbuddy-quota-switch{display:flex;align-items:center;gap:4px;min-width:0;flex:1 1 auto}
.dsh-workbuddy-quota-switch-label{flex:none;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-workbuddy-quota-auto{display:flex;align-items:center;gap:4px;min-width:0;flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dsh-workbuddy-quota-auto-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-workbuddy-quota-spacer{flex:1 1 auto;min-width:0}
.dsh-workbuddy-quota-trigger{display:inline-flex;align-items:center;gap:3px;flex:0 1 auto;min-width:0;max-width:80px;height:24px;box-sizing:border-box;padding:0 5px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer}
.dsh-workbuddy-quota-trigger:hover,.dsh-workbuddy-quota-trigger[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-workbuddy-quota-trigger:focus-visible{outline:2px solid var(--dsw-alias-border-l3);outline-offset:2px}
.dsh-workbuddy-quota-trigger-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-workbuddy-quota-chevron{flex:none;display:inline-flex;color:var(--dsw-alias-label-tertiary)}
.dsh-workbuddy-quota-menu{position:fixed;inset:auto;z-index:1001;margin:0;min-width:200px;max-width:min(280px,calc(100vw - 24px));box-sizing:border-box;padding:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 4px 16px #0002;font-size:13px;line-height:20px;outline:none}
.dsh-workbuddy-quota-menu-head{padding:6px 8px 4px;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dsh-workbuddy-quota-account{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;box-sizing:border-box;margin:0;padding:7px 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;text-align:start;cursor:pointer}
.dsh-workbuddy-quota-account:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-workbuddy-quota-account[aria-current=true]{font-weight:400}
.dsh-workbuddy-quota-account:disabled{cursor:default;opacity:.6}
.dsh-workbuddy-quota-account-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-workbuddy-quota-account-meta{flex:none;font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary)}
.dsh-workbuddy-quota-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dsh-workbuddy-quota-icon:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-workbuddy-quota-icon:focus-visible{outline:2px solid var(--dsw-alias-border-l3);outline-offset:2px}
.dsh-workbuddy-quota-hint{margin:2px 0 0;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
.dsh-workbuddy-quota-note{margin-top:6px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary)}
`;
		/** One pack or limit row: label, value, and an optional single-line timestamp. */
		function QuotaRow(props) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "dsh-workbuddy-quota-row",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: props.label }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: props.value }),
					props.time === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "dsh-workbuddy-quota-time",
						children: props.time
					})
				]
			});
		}
		/** The sidebar's own `settings-outline` glyph: rounded stroke, currentColor. */
		function SettingsIcon() {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
				width: "16",
				height: "16",
				viewBox: ".5 .5 15 15",
				fill: "none",
				"aria-hidden": "true",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					strokeWidth: 1.5,
					stroke: "currentColor",
					d: "M8 9.75012C8.9665 9.75012 9.75 8.96662 9.75 8.00012C9.75 7.03362 8.9665 6.25012 8 6.25012C7.0335 6.25012 6.25 7.03362 6.25 8.00012C6.25 8.96662 7.0335 9.75012 8 9.75012Z"
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
					vectorEffect: "non-scaling-stroke",
					strokeWidth: 1.5,
					stroke: "currentColor",
					strokeMiterlimit: 10,
					d: "M13.0107 7.79377C12.9505 7.89401 12.9205 7.94413 12.9205 7.99951C12.9205 8.0549 12.9505 8.10502 13.0106 8.20528L13.9849 9.83006C14.045 9.93029 14.0751 9.9804 14.0751 10.0358C14.0751 10.0911 14.045 10.1413 13.9849 10.2415L13.0037 11.8777C12.9468 11.9726 12.9184 12.0201 12.8725 12.0461C12.8267 12.072 12.7713 12.072 12.6607 12.072H10.6704C10.5598 12.072 10.5045 12.072 10.4586 12.098C10.4128 12.1239 10.3843 12.1714 10.3274 12.2662L9.33825 13.9142C9.28133 14.009 9.25287 14.0564 9.20703 14.0823C9.16118 14.1083 9.10588 14.1083 8.99529 14.1083H7.00486C6.89426 14.1083 6.83896 14.1083 6.79312 14.0823C6.74727 14.0564 6.71881 14.009 6.6619 13.9142L5.67273 12.2662C5.61581 12.1714 5.58735 12.1239 5.54151 12.098C5.49566 12.072 5.44036 12.072 5.32977 12.072H3.33945C3.2288 12.072 3.17347 12.072 3.12761 12.0461C3.08176 12.0201 3.0533 11.9726 2.9964 11.8777L2.0152 10.2415C1.9551 10.1413 1.92505 10.0911 1.92505 10.0358C1.92505 9.9804 1.9551 9.93029 2.0152 9.83006L2.98951 8.20528C3.04963 8.10502 3.07969 8.0549 3.07969 7.99951C3.07968 7.94413 3.04961 7.89401 2.98946 7.79377L2.01529 6.17011C1.95514 6.06987 1.92507 6.01975 1.92507 5.96437C1.92506 5.90899 1.95512 5.85886 2.01524 5.7586L2.9964 4.1224C3.0533 4.0275 3.08176 3.98005 3.12761 3.95408C3.17347 3.92811 3.2288 3.92811 3.33945 3.92811H5.32977C5.44036 3.92811 5.49566 3.92811 5.54151 3.90216C5.58735 3.87621 5.61581 3.82879 5.67273 3.73397L6.6619 2.08599C6.71881 1.99116 6.74727 1.94375 6.79312 1.9178C6.83896 1.89185 6.89426 1.89185 7.00486 1.89185H8.99529C9.10588 1.89185 9.16118 1.89185 9.20703 1.9178C9.25287 1.94375 9.28133 1.99116 9.33825 2.08599L10.3274 3.73397C10.3843 3.82879 10.4128 3.87621 10.4586 3.90216C10.5045 3.92811 10.5598 3.92811 10.6704 3.92811H12.6607C12.7713 3.92811 12.8267 3.92811 12.8725 3.95408C12.9184 3.98005 12.9468 4.0275 13.0037 4.1224L13.9849 5.7586C14.045 5.85886 14.0751 5.90899 14.0751 5.96437C14.0751 6.01975 14.045 6.06987 13.9849 6.17011L13.0107 7.79377Z"
				})]
			});
		}
		/** A small downward caret for the account menu trigger. */
		function CaretDown() {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("svg", {
				width: "10",
				height: "10",
				viewBox: "0 0 10 10",
				fill: "none",
				"aria-hidden": "true",
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
					d: "M2.2 3.6 5 6.4l2.8-2.8",
					stroke: "currentColor",
					strokeWidth: "1.4",
					strokeLinecap: "round",
					strokeLinejoin: "round"
				})
			});
		}
		/** One refusal's label; `daily_model` is the only kind an automatic switch acts on. */
		function limitLabel(kind, t) {
			if (kind === "daily_model") return t("quotaDailyShort");
			if (kind === "model_busy") return t("quotaBusyShort");
			if (kind === "cycle_quota") return t("quotaCycleShort");
			if (kind === "credits_exhausted") return t("quotaCreditsShort");
			return t("quotaUnknownShort");
		}
		/** `12/21 19:27`: short enough to keep a row on one line. */
		function shortTime(value) {
			const date = new Date(value);
			const pad = (part) => String(part).padStart(2, "0");
			return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
		}
		function ComposerQuota({ directory, ...props }) {
			const { current } = (0, react.useSyncExternalStore)((listener) => directory.subscribe(listener), () => directory.getSnapshot());
			const region = current?.provider === "workbuddy-cn" ? "cn" : current?.provider === "workbuddy-ai" ? "global" : void 0;
			return region === void 0 || current === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(QuotaControl, {
				region,
				model: current.model,
				...props
			}, `${region}:${current.model}`);
		}
		function QuotaControl({ region, model, t }) {
			const [quota, setQuota] = (0, react.useState)();
			const [open, setOpen] = (0, react.useState)(false);
			const pinned = (0, react.useRef)(false);
			const dismissTimer = (0, react.useRef)(void 0);
			const trigger = (0, react.useRef)(null);
			const panel = (0, react.useRef)(null);
			const panelId = (0, react.useId)();
			const [busy, setBusy] = (0, react.useState)(false);
			const [notice, setNotice] = (0, react.useState)(void 0);
			const [menuOpen, setMenuOpen] = (0, react.useState)(false);
			const menuRef = (0, react.useRef)(null);
			const menuTrigger = (0, react.useRef)(null);
			const menuId = (0, react.useId)();
			const [now, setNow] = (0, react.useState)(() => Date.now());
			/** One control write; the quota read below repaints the result. */
			const control = async (body) => {
				const key = quota?.controlKey;
				if (key === void 0) return;
				setBusy(true);
				setNotice(void 0);
				try {
					const response = await fetch(WORKBUDDY_CONTROL_PATH, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							[WORKBUDDY_CONTROL_KEY_HEADER]: key
						},
						body: JSON.stringify(body)
					});
					if (!response.ok) setNotice(t("quotaSwitchFailed", { message: `HTTP ${response.status}` }));
					else window.dispatchEvent(new Event("dsh-workbuddy:accounts-changed"));
				} catch (error) {
					setNotice(t("quotaSwitchFailed", { message: error instanceof Error ? error.message : String(error) }));
				} finally {
					setBusy(false);
				}
			};
			(0, react.useEffect)(() => {
				if (document.getElementById(STYLE_ID) !== null) return;
				const tag = document.createElement("style");
				tag.id = STYLE_ID;
				tag.textContent = STYLE;
				document.head.append(tag);
			}, []);
			(0, react.useEffect)(() => {
				let controller;
				const refresh = () => {
					controller?.abort();
					const request = new AbortController();
					controller = request;
					fetch(`${WORKBUDDY_STATUS_PATH}?${new URLSearchParams({
						quota: region,
						model
					})}`, { signal: request.signal }).then(async (response) => {
						if (!response.ok) throw new Error(`HTTP ${response.status}`);
						const data = await response.json();
						if (!request.signal.aborted) setQuota(data);
					}).catch(() => {
						if (!request.signal.aborted) setQuota({ unavailable: true });
					});
				};
				const invalidate = () => {
					setQuota(void 0);
					refresh();
				};
				refresh();
				const timer = window.setInterval(refresh, 5e3);
				window.addEventListener("dsh-workbuddy:accounts-changed", invalidate);
				return () => {
					controller?.abort();
					window.clearInterval(timer);
					window.removeEventListener("dsh-workbuddy:accounts-changed", invalidate);
				};
			}, [region, model]);
			(0, react.useEffect)(() => () => window.clearTimeout(dismissTimer.current), []);
			const hasReset = open && quota?.limit?.resetAt !== void 0;
			(0, react.useEffect)(() => {
				if (!hasReset) return;
				setNow(Date.now());
				const timer = window.setInterval(() => {
					setNow(Date.now());
				}, 1e3);
				return () => {
					window.clearInterval(timer);
				};
			}, [hasReset]);
			(0, react.useEffect)(() => {
				if (!menuOpen) return;
				const popup = menuRef.current;
				const anchor = menuTrigger.current;
				if (popup === null || anchor === null) return;
				const place = () => {
					const rect = anchor.getBoundingClientRect();
					const box = popup.getBoundingClientRect();
					const left = Math.min(Math.max(12, rect.left), window.innerWidth - box.width - 12);
					const below = rect.bottom + 6;
					const above = rect.top - box.height - 6;
					popup.style.left = `${left}px`;
					popup.style.top = `${below + box.height > window.innerHeight - 12 && above >= 12 ? above : below}px`;
				};
				if (typeof popup.showPopover === "function") {
					popup.setAttribute("popover", "manual");
					popup.showPopover();
				}
				place();
				const outside = (event) => {
					if (event.target instanceof Node && !anchor.contains(event.target) && !popup.contains(event.target)) setMenuOpen(false);
				};
				const escape = (event) => {
					if (event.key !== "Escape") return;
					event.stopPropagation();
					setMenuOpen(false);
					anchor.focus();
				};
				window.addEventListener("resize", place);
				document.addEventListener("pointerdown", outside);
				document.addEventListener("keydown", escape, true);
				return () => {
					if (popup.isConnected) popup.hidePopover?.();
					window.removeEventListener("resize", place);
					document.removeEventListener("pointerdown", outside);
					document.removeEventListener("keydown", escape, true);
				};
			}, [menuOpen]);
			(0, react.useEffect)(() => {
				setOpen(false);
				pinned.current = false;
			}, [model]);
			(0, react.useLayoutEffect)(() => {
				const popup = panel.current;
				const anchor = trigger.current;
				if (!open || popup === null || anchor === null) return;
				const place = () => {
					const rect = anchor.getBoundingClientRect();
					const box = popup.getBoundingClientRect();
					const left = Math.min(Math.max(12, rect.right - box.width), window.innerWidth - box.width - 12);
					const above = rect.top - box.height - 8;
					popup.style.left = `${Math.max(12, left)}px`;
					popup.style.top = `${above >= 12 ? above : rect.bottom + 8}px`;
				};
				place();
				if (typeof popup.showPopover === "function") {
					popup.setAttribute("popover", "manual");
					popup.showPopover();
				}
				const outside = (event) => {
					if (event.target instanceof Node && !anchor.contains(event.target) && !popup.contains(event.target)) dismiss();
				};
				const escape = (event) => {
					if (event.key !== "Escape") return;
					event.preventDefault();
					dismiss();
					trigger.current?.focus();
				};
				window.addEventListener("resize", place);
				document.addEventListener("pointerdown", outside);
				document.addEventListener("keydown", escape);
				return () => {
					if (popup.isConnected) popup.hidePopover?.();
					window.removeEventListener("resize", place);
					document.removeEventListener("pointerdown", outside);
					document.removeEventListener("keydown", escape);
				};
			}, [open]);
			const dismiss = () => {
				window.clearTimeout(dismissTimer.current);
				pinned.current = false;
				setOpen(false);
			};
			const enter = () => {
				window.clearTimeout(dismissTimer.current);
				setOpen(true);
			};
			const leave = () => {
				window.clearTimeout(dismissTimer.current);
				if (!pinned.current) dismissTimer.current = window.setTimeout(dismiss, 150);
			};
			const credits = quota?.credits;
			const packs = spendableCreditPackages(credits?.accounts ?? []);
			const plan = packs.find((pack) => pack.capacityType === 4 && pack.size > 0 && pack.remain <= pack.size);
			const reward = packs.find((pack) => pack.capacityType === 1 && pack.expiresAt !== void 0);
			const total = credits === void 0 || credits.total < 0 ? void 0 : credits.accounts.length === 0 ? credits.total : packs.reduce((sum, pack) => sum + pack.remain, 0);
			const limit = quota?.limit;
			const summary = quota?.unavailable ? t("quotaUnavailable") : credits === void 0 ? t(quota !== void 0 && quota.accountId === void 0 ? "signedOut" : "quotaLoading") : total === void 0 ? t("quotaUnlimited") : t("quotaRemaining", { credits: total.toLocaleString() });
			const display = quota?.quotaDisplay ?? "bar";
			const highest = quota?.todayHighest !== void 0 && quota.todayHighest > 0 ? quota.todayHighest : void 0;
			const ratio = total !== void 0 && highest !== void 0 ? Math.max(0, Math.min(1, total / highest)) : void 0;
			const ratioLabel = total !== void 0 && highest !== void 0 ? t("quotaTodayRatio", {
				remaining: total.toLocaleString(),
				total: highest.toLocaleString()
			}) : summary;
			const resetAt = limit?.resetAt;
			const observedAt = limit?.observedAt;
			const countdown = resetAt !== void 0 && observedAt !== void 0 && resetAt > now ? {
				remainingMs: resetAt - now,
				spanMs: Math.max(1, resetAt - observedAt)
			} : void 0;
			if (display === "off") return null;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				ref: trigger,
				type: "button",
				className: "dsh-workbuddy-quota",
				"aria-haspopup": "dialog",
				"aria-expanded": open,
				"aria-controls": open ? panelId : void 0,
				onMouseEnter: enter,
				onMouseLeave: leave,
				onClick: () => {
					window.clearTimeout(dismissTimer.current);
					if (pinned.current) {
						dismiss();
						return;
					}
					pinned.current = true;
					setOpen(true);
				},
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					className: "dsh-workbuddy-quota-window",
					children: display === "percent" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "dsh-workbuddy-quota-pct",
						children: ratio === void 0 ? summary : `${Math.round(ratio * 100)}%`
					}) : ratio === void 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: summary }) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("progress", {
						className: "dsh-workbuddy-quota-bar",
						max: 1,
						value: ratio,
						"aria-label": ratioLabel,
						title: ratioLabel
					})
				})
			}), open ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				id: panelId,
				ref: panel,
				role: "dialog",
				"aria-label": t("quotaDetails"),
				tabIndex: -1,
				className: "dsh-workbuddy-quota-popover",
				onMouseEnter: enter,
				onMouseLeave: leave,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(QuotaRow, {
						label: t("quotaTotal"),
						value: ratio === void 0 ? summary : ratioLabel
					}),
					plan === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(QuotaRow, {
						label: t("creditBucketPlan"),
						value: `${plan.remain.toLocaleString()} / ${plan.size.toLocaleString()}`,
						...plan.expiresAt === void 0 ? {} : { time: t("quotaExpiresAt", { time: shortTime(plan.expiresAt) }) }
					}),
					reward === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(QuotaRow, {
						label: t("creditBucketBonus"),
						value: reward.remain.toLocaleString(),
						...reward.expiresAt === void 0 ? {} : { time: t("quotaExpiresAt", { time: shortTime(reward.expiresAt) }) }
					}),
					limit === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(QuotaRow, {
						label: limitLabel(limit.kind, t),
						value: shortTime(limit.observedAt),
						...limit.resetAt === void 0 ? {} : { time: t("quotaRetryAt", { time: shortTime(limit.resetAt) }) }
					}),
					countdown === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dsh-workbuddy-quota-count",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("progress", {
							className: "dsh-workbuddy-quota-bar",
							max: countdown.spanMs,
							value: countdown.remainingMs,
							"aria-hidden": "true"
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("quotaResetCountdown", { time: formatCountdown(countdown.remainingMs) }) })]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dsh-workbuddy-quota-actions",
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							className: "dsh-workbuddy-quota-switch",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "dsh-workbuddy-quota-switch-label",
									children: t("quotaSwitchAccount")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
									ref: menuTrigger,
									type: "button",
									className: "dsh-workbuddy-quota-trigger",
									"aria-haspopup": "menu",
									"aria-expanded": menuOpen,
									"aria-controls": menuOpen ? menuId : void 0,
									disabled: busy || (quota?.accounts?.length ?? 0) < 2,
									onClick: () => {
										setMenuOpen((value) => !value);
									},
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "dsh-workbuddy-quota-trigger-label",
										children: quota?.accounts?.find((account) => account.id === quota.accountId)?.label ?? "—"
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "dsh-workbuddy-quota-chevron",
										children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(CaretDown, {})
									})]
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "dsh-workbuddy-quota-spacer",
									"aria-hidden": "true"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
									className: "dsh-workbuddy-quota-auto",
									title: t("quotaAutoSwitchHint"),
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Switch, {
										checked: quota?.autoSwitchOnLimit === true,
										label: t("quotaAutoSwitch"),
										disabled: busy || quota?.controlKey === void 0,
										onChange: (enabled) => {
											control({
												action: "setAutoSwitchOnLimit",
												enabled
											});
										}
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "dsh-workbuddy-quota-auto-label",
										children: t("quotaAutoSwitch")
									})]
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: "dsh-workbuddy-quota-icon",
									"aria-label": t("quotaSettings"),
									title: t("quotaSettings"),
									onClick: () => {
										dismiss();
										openSettingsSection({
											lookups: {
												trigger: () => {
													const element = document.querySelector("[data-slot=\"sidebar.settings\"] button");
													return element === null ? void 0 : {
														label: element.textContent?.trim() ?? "",
														click: () => {
															element.click();
														},
														get expanded() {
															return element.getAttribute("aria-expanded") === "true";
														}
													};
												},
												menuEntry: () => {
													const element = document.querySelector("[role=\"menu\"] button[role=\"menuitem\"]:not([aria-haspopup])");
													return element === null ? void 0 : {
														label: element.textContent?.trim() ?? "",
														click: () => {
															element.click();
														}
													};
												},
												panelRows: () => [...document.querySelectorAll("[data-shortcut-modal=\"settings\"] nav button")].map((element) => ({
													label: element.textContent?.trim() ?? "",
													click: () => {
														element.click();
													}
												}))
											},
											navLabel: t("nav"),
											clock: {
												schedule: (run, delay) => window.setInterval(run, delay),
												cancel: (handle) => {
													window.clearInterval(handle);
												}
											}
										});
									},
									children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(SettingsIcon, {})
								})
							]
						})
					}),
					menuOpen ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						ref: menuRef,
						id: menuId,
						role: "menu",
						tabIndex: -1,
						"aria-label": t("quotaSwitchAccount"),
						className: "dsh-workbuddy-quota-menu",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "dsh-workbuddy-quota-menu-head",
							children: t("quotaSwitchAccount")
						}), (quota?.accounts ?? []).map((account) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
							type: "button",
							role: "menuitem",
							className: "dsh-workbuddy-quota-account",
							"aria-current": account.selected ? true : void 0,
							disabled: busy || account.selected,
							onClick: () => {
								setMenuOpen(false);
								if (!account.selected) control({
									action: "selectAccount",
									region,
									accountId: account.id
								});
							},
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "dsh-workbuddy-quota-account-name",
								children: account.label
							}), account.selected ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: "dsh-workbuddy-quota-account-meta",
								children: t("quotaCurrent")
							}) : null]
						}, account.id))]
					}) : null,
					(quota?.accounts?.length ?? 0) < 2 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "dsh-workbuddy-quota-hint",
						children: t("quotaNoOtherAccount")
					}) : null,
					quota?.autoSwitchOnLimit === true && (quota?.accounts?.length ?? 0) >= 2 && !quota.accounts?.some((account) => account.backup === true) ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "dsh-workbuddy-quota-hint",
						children: t("quotaNoBackup")
					}) : null,
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "dsh-workbuddy-quota-hint",
						children: t("quotaAutoSwitchHint")
					}),
					quota?.lastAutoSwitch === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "dsh-workbuddy-quota-note",
						children: t("quotaAutoSwitched", {
							model: quota.lastAutoSwitch.model,
							account: quota.accounts?.find((account) => account.id === quota.lastAutoSwitch?.to)?.label ?? quota.lastAutoSwitch.to
						})
					}),
					notice === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "dsh-workbuddy-quota-note",
						children: notice
					})
				]
			}) : null] });
		}
		//#endregion
		//#region src/client/index.tsx
		/**
		* Browser half: the WorkBuddy account and model-policy card as its own
		* section of the Settings sidebar.
		*
		* @module dsh-workbuddy/client
		*/
		/** Stable browser-plugin name. */
		const name = "dsh-workbuddy-client";
		/**
		* Client services required by the Plugin configuration contribution.
		*
		* The `settings.section` slot is declared by `@deepseek-ai/dsh-client-ui-settings`
		* (through its settings-shell/general parts) and rendered as one entry of the
		* Settings sidebar, and the card's copy registers through
		* `@deepseek-ai/dsh-client-locale`; both are named in the package's
		* `dsh.client.inject` list, so cordis has activated them before this plugin's
		* fiber starts.
		*/
		const inject = ["slots", "locale"];
		/**
		* Register the card copy and the WorkBuddy card as one Settings sidebar
		* section.
		*
		* The body is wrapped so that a slot-API breaking change degrades to a
		* `console.error` instead of throwing into the DSH loader and raising the
		* "Failed to load plugins" banner. The host provider keeps working: the
		* `workbuddy-ai` model channel is unaffected, and
		* `dsh-workbuddy status` reports host health via the heartbeat file.
		*/
		function apply(ctx) {
			try {
				const namespace = "settings.workbuddy-ai";
				ctx.effect(() => ctx.locale.register(namespace, {
					zh,
					en
				}), "dsh-workbuddy: settings copy");
				const t = ctx.locale.bind(namespace);
				ctx.slots.inject("settings.section", () => ctx.slots.register({
					name: "settings.section",
					id: "workbuddy-ai",
					order: 16,
					label: () => t("nav"),
					locale: namespace,
					inject: () => ({ t })
				}, WorkBuddyPluginCard));
				ctx.inject?.(["modelDirectories"], (scope) => {
					const directories = scope.get?.("modelDirectories");
					if (directories === void 0) return;
					scope.slots.inject("conversation.input.right", () => scope.slots.register({
						name: "conversation.input.right",
						id: "workbuddy-quota",
						order: 15,
						locale: namespace,
						inject: (sessionId) => ({
							directory: directories.directoryFor(sessionId).store,
							t
						})
					}, ComposerQuota));
				});
				ctx.effect(() => startCheckinNotifier({
					title: t("checkinFailedNotice"),
					failed: t("checkinFailed"),
					unsupported: t("notificationUnsupported")
				}), "dsh-workbuddy: check-in notice");
			} catch (error) {
				console.error("[dsh-workbuddy] client card failed to load (host provider unaffected):", error);
			}
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		exports.name = name;
		return module.exports;
	}
});
