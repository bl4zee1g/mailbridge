import PostalMime, { type Address, type Email } from "postal-mime";

interface Env {
	/** Temporary store for incoming messages, drained by the homelab server. */
	MAIL: KVNamespace;
	/** Host whose A records are allowed to call the fetch API. */
	ALLOWED_HOST?: string;
	/** Bearer token the polling server sends. */
	API_TOKEN?: string;
	/** Discord webhook for new-mail notifications (optional). */
	DISCORD_WEBHOOK?: string;
	/** Uptime Kuma push URL used by the cron trigger (optional). */
	KUMA_PUSH_URL?: string;
	/** Comma/space separated addresses whose notifications omit mail content. */
	PRIVATE_ADDRESSES?: string;
}

interface MailMeta {
	from: string;
	to: string;
	size: number;
	ts: number;
	/** True when the recipient is on PRIVATE_ADDRESSES; the server files based on this. */
	private?: boolean;
}

const MAX_BYTES = 25 * 1024 * 1024;
/** Cron marks the check down when the oldest queued message is older than this. */
const MAIL_STALE_MS = 120_000;
const MAX_DESC = 3800;

const NAMED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", zwnj: "", zwj: "" };
const INVISIBLES =
	/[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;

const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function decodeEntities(s: string): string {
	return s.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec, hex, name) => {
		if (name) return NAMED[String(name).toLowerCase()] ?? match;
		const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
		try {
			return String.fromCodePoint(cp);
		} catch {
			return "";
		}
	});
}

function stripHtml(s: string): string {
	return decodeEntities(
		s
			.replace(/<!--[\s\S]*?-->/g, "")
			.replace(/<(\w+)[^>]*display:\s*none[^>]*>[\s\S]*?<\/\1>/gi, "")
			.replace(/<!doctype[^>]*>/gi, "")
			.replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, "")
			.replace(/<br\s*\/?>|<\/(p|div|tr|h[1-6]|li)>/gi, "\n")
			.replace(/<[^>]+>/g, ""),
	);
}

function cleanBody(email: { text?: string; html?: string }): string {
	const source = email.text?.trim() || email.html || "";
	const plain = /<(!doctype|html|head|body|div|table|p|br|style|meta)\b|<!--/i.test(source) ? stripHtml(source) : decodeEntities(source);
	const body = plain
		.replace(INVISIBLES, "")
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return body || "*(empty body)*";
}

function privateAddresses(env: Env): Set<string> {
	return new Set(
		(env.PRIVATE_ADDRESSES ?? "")
			.split(/[\s,]+/)
			.map((a) => a.trim().toLowerCase())
			.filter(Boolean),
	);
}

/** A recipient is private when its plus-address-stripped form is on the list. */
function isPrivate(to: string, env: Env): boolean {
	const [local = "", domain = ""] = to.toLowerCase().split("@");
	return privateAddresses(env).has(`${local.split("+")[0]}@${domain}`);
}

const formatAddress = (a: Address): string => (a.name ? `${a.name} <${a.address}>` : a.address || "unknown");

async function fullPayload(raw: ArrayBuffer, from: string, to: string) {
	let email: Partial<Email>;
	try {
		email = await PostalMime.parse(raw);
	} catch (err) {
		console.error("[discord] failed to parse mail:", err);
		email = { subject: undefined, text: "*(could not parse message body)*" };
	}
	const attachments = (email.attachments ?? []).map(
		(a) =>
			`• ${a.filename || "unnamed"} (${a.mimeType}, ${Math.ceil(
				(typeof a.content === "string" ? a.content.length : a.content.byteLength) / 1024,
			)} KB)`,
	);
	const fields = [
		{ name: "From", value: clip(email.from ? formatAddress(email.from) : from, 1024), inline: false },
		{ name: "Tried to reach", value: clip(to, 1024), inline: false },
	];
	if (email.cc?.length) fields.push({ name: "Cc", value: clip(email.cc.map(formatAddress).join(", "), 1024), inline: false });
	if (attachments.length)
		fields.push({ name: `Attachments (${attachments.length})`, value: clip(attachments.join("\n"), 1024), inline: false });
	const sent = email.date ? new Date(email.date) : new Date();
	return {
		username: "Mail",
		content: `📭 New E-Mail on \`${clip(to, 200)}\``,
		allowed_mentions: { parse: [] },
		// never let mail content ping anyone
		embeds: [
			{
				title: clip(email.subject || "(no subject)", 256),
				description: clip(cleanBody(email), MAX_DESC),
				color: 5793266,
				fields,
				timestamp: (Number.isNaN(sent.getTime()) ? new Date() : sent).toISOString(),
				footer: { text: `Size: ${Math.ceil(raw.byteLength / 1024)} KB` },
			},
		],
	};
}

function privatePayload(to: string) {
	return {
		username: "Mail",
		content: `📭 New E-Mail on \`${clip(to, 200)}\``,
		allowed_mentions: { parse: [] },
	};
}

async function notifyDiscord(webhook: string, raw: ArrayBuffer, from: string, to: string, env: Env): Promise<void> {
	const payload = isPrivate(to, env) ? privatePayload(to) : await fullPayload(raw, from, to);
	const res = await fetch(webhook, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(15_000),
	});
	if (!res.ok) throw new Error(`Discord webhook failed: ${res.status} ${await res.text()}`);
}

function timingSafeEqual(a: string, b: string): boolean {
	const ea = new TextEncoder().encode(a);
	const eb = new TextEncoder().encode(b);
	if (ea.byteLength !== eb.byteLength) return false;
	const subtle = crypto.subtle as SubtleCrypto & {
		timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
	};
	return subtle.timingSafeEqual(ea, eb);
}

const FRESH_MS = 60_000;
const STALE_MS = 3_600_000;
let allowed: { ips: string[]; fetched: number } | null = null;

/** The IPs that `host` currently resolves to, cached; used to admit only the homelab. */
async function allowedIps(host: string): Promise<string[] | null> {
	const now = Date.now();
	if (allowed && now - allowed.fetched < FRESH_MS) return allowed.ips;
	try {
		const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`, {
			headers: { accept: "application/dns-json" },
		});
		if (res.ok) {
			const j = (await res.json()) as { Status?: number; Answer?: { type: number; data: string }[] };
			const ips = (j.Answer ?? []).filter((a) => a.type === 1).map((a) => a.data);
			if (j.Status === 0 && ips.length > 0) {
				allowed = { ips, fetched: now };
				return ips;
			}
		}
	} catch {
		// fall through to the stale cache
	}
	return allowed && now - allowed.fetched < STALE_MS ? allowed.ips : null;
}

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

export default {
	async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
		if (message.rawSize > MAX_BYTES) {
			message.setReject("Message too large");
			return;
		}
		const raw = await new Response(message.raw).arrayBuffer();
		const ts = Date.now();
		const id = `${String(ts).padStart(13, "0")}-${crypto.randomUUID()}`;
		const meta: MailMeta = {
			from: message.from,
			to: message.to,
			size: raw.byteLength,
			ts,
			private: isPrivate(message.to, env),
		};
		// spam@ is a notification-only sink: never stored, only pushed to Discord.
		if (message.to.split("@")[0]?.toLowerCase() === "spam") {
			if (!env.DISCORD_WEBHOOK) throw new Error("spam: DISCORD_WEBHOOK not set, refusing to store");
			await notifyDiscord(env.DISCORD_WEBHOOK, raw, message.from, message.to, env);
			return;
		}
		await env.MAIL.put(id, raw, { metadata: meta });
		if (env.DISCORD_WEBHOOK) {
			ctx.waitUntil(
				notifyDiscord(env.DISCORD_WEBHOOK, raw, message.from, message.to, env).catch((e) =>
					console.error("[discord]", e),
				),
			);
		}
	},

	// Cron (every minute): report to Uptime Kuma whether mail has been sitting in KV too long.
	// Keys are zero-padded ms timestamps, so the first key from list() is the oldest message.
	async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
		if (!env.KUMA_PUSH_URL) throw new Error("KUMA_PUSH_URL secret not set");
		const { keys } = await env.MAIL.list({ limit: 1 });
		const oldest = keys[0];
		const age = oldest?.metadata ? Date.now() - (oldest.metadata as MailMeta).ts : 0;
		const down = age > MAIL_STALE_MS;
		const q = new URLSearchParams({
			status: down ? "down" : "up",
			msg: down ? `mail uncollected for ${Math.round(age / 1e3)}s` : "OK",
			ping: String(age),
		});
		const res = await fetch(`${env.KUMA_PUSH_URL}?${q}`);
		if (!res.ok) throw new Error(`kuma push failed: HTTP ${res.status}`);
	},

	async fetch(request: Request, env: Env): Promise<Response> {
		const ips = env.ALLOWED_HOST ? await allowedIps(env.ALLOWED_HOST) : null;
		if (!ips) return json({ error: "allowed address unavailable" }, 503);
		if (!ips.includes(request.headers.get("cf-connecting-ip") ?? "")) return json({ error: "forbidden" }, 403);
		const auth = request.headers.get("authorization") ?? "";
		if (!env.API_TOKEN || !timingSafeEqual(auth, `Bearer ${env.API_TOKEN}`)) {
			return json({ error: "unauthorized" }, 401);
		}
		const url = new URL(request.url);
		const path = url.pathname;
		if (path === "/v1/messages" && request.method === "GET") {
			const limit = Math.min(Number(url.searchParams.get("limit")) || 100, 1000);
			const cursor = url.searchParams.get("cursor") || undefined;
			const res = await env.MAIL.list({ limit, cursor });
			return json({
				messages: res.keys.map((k) => ({ id: k.name, ...(k.metadata as MailMeta | null) })),
				cursor: res.list_complete ? null : res.cursor,
			});
		}
		const m = path.match(/^\/v1\/messages\/([A-Za-z0-9-]+)$/);
		if (m) {
			const id = m[1]!;
			if (request.method === "GET") {
				const { value, metadata } = await env.MAIL.getWithMetadata<MailMeta>(id, "stream");
				if (!value) return json({ error: "not found" }, 404);
				return new Response(value, {
					headers: {
						"content-type": "message/rfc822",
						"x-mail-from": metadata?.from ?? "",
						"x-mail-to": metadata?.to ?? "",
						"x-mail-ts": String(metadata?.ts ?? ""),
					},
				});
			}
			if (request.method === "DELETE") {
				await env.MAIL.delete(id);
				return json({ ok: true });
			}
		}
		return json({ error: "not found" }, 404);
	},
};
