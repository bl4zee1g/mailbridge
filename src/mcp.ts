#!/usr/bin/env bun
/**
 * MCP (stdio) server for mailbridge: read mailboxes and send mail.
 *
 * Runs beside the IMAP/SMTP server and opens the same SQLite store. Reads and sends are safe
 * across processes (SQLite WAL); flag changes made elsewhere are only visible to the running
 * IMAP server on its next store event, which is why this server does not mutate mail.
 *
 * stdout carries JSON-RPC only; diagnostics go to stderr.
 */
import { randomUUID } from "node:crypto";
import { loadConfig, type Config } from "./config.ts";
import { F_SEEN, SYSTEM_FLAGS, Store, rowEnvelope, rowStructure, type MailboxRow, type MessageRow } from "./store.ts";
import { bodyText, type Addr, type Envelope, type Part } from "./mime.ts";
import { encodeSubject, prepareOutgoing } from "./rewrite.ts";
import { relay } from "./relay.ts";

const VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"];
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const MAX_TEXT = 50_000;

const log = (...args: unknown[]) => console.error("[mcp]", ...args);

// ---------------------------------------------------------------- formatting

function addressesText(list: Addr[] | undefined): string {
	return (list ?? [])
		.map((a) => {
			const box = a.mailbox && a.host ? `${a.mailbox}@${a.host}` : (a.mailbox ?? "");
			return a.name ? `${a.name} <${box}>` : box;
		})
		.join(", ");
}

function flagNames(row: MessageRow): string[] {
	const out = SYSTEM_FLAGS.filter(([, bit]) => (row.flags & bit) !== 0).map(([name]) => name);
	for (const k of row.keywords.split(" ")) if (k) out.push(k);
	return out;
}

function headerOf(p: Part, name: string): string | null {
	for (const [k, v] of p.params) if (k.toUpperCase() === name) return v;
	return null;
}

function fileName(p: Part): string | null {
	const fromDisposition = p.disposition?.params.find(([k]) => k.toUpperCase() === "FILENAME")?.[1];
	return fromDisposition ?? headerOf(p, "NAME");
}

function attachmentsOf(root: Part): { type: string; filename: string | null; size: number }[] {
	const out: { type: string; filename: string | null; size: number }[] = [];
	const walk = (p: Part) => {
		if (p.children) {
			p.children.forEach(walk);
			return;
		}
		if (p.type === "TEXT" && !p.disposition) return;
		out.push({ type: `${p.type}/${p.subtype}`, filename: fileName(p), size: p.size });
	};
	walk(root);
	return out;
}

function messageSummary(row: MessageRow): Record<string, unknown> {
	const env: Envelope = rowEnvelope(row);
	return {
		uid: row.uid,
		from: addressesText(env.from),
		to: addressesText(env.to),
		cc: addressesText(env.cc),
		subject: row.h_subject,
		date: row.h_date || row.internaldate ? new Date((row.h_date || row.internaldate) * 1000).toISOString() : null,
		seen: (row.flags & F_SEEN) !== 0,
		flagged: (row.flags & 4) !== 0,
		flags: flagNames(row),
		size: row.size,
	};
}

// ---------------------------------------------------------------- sending

export interface ComposeInput {
	from: string;
	to: string[];
	cc?: string[];
	subject: string;
	body: string;
	host: string;
}

/** Builds a minimal UTF-8 text/plain RFC 5322 message. `prepareOutgoing` rewrites From and subject tags. */
export function composeMessage(input: ComposeInput): Buffer {
	const eol = "\r\n";
	const cc = input.cc ?? [];
	const body = input.body.replace(/\r\n?/g, "\n").replace(/\n/g, eol);
	const lines = [
		`From: ${input.from}`,
		`To: ${input.to.join(", ")}`,
		...(cc.length ? [`Cc: ${cc.join(", ")}`] : []),
		encodeSubject(input.subject || "(no subject)", eol),
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: <${randomUUID()}@${input.host.replace(/[^A-Za-z0-9.-]/g, "")}>`,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: 8bit",
	];
	return Buffer.from(lines.join(eol) + eol + eol + (body.endsWith(eol) ? body : body + eol), "utf8");
}

const ADDRESS = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+$/;

function asList(value: unknown): string[] {
	if (value === undefined || value === null) return [];
	if (Array.isArray(value)) return value.map(String);
	return String(value)
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

// ---------------------------------------------------------------- tools

const TOOLS = [
	{
		name: "list_mailboxes",
		description: "List mailboxes with message, unseen and size counts.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "list_messages",
		description: "List messages in a mailbox, newest first. Subject/from/to are decoded.",
		inputSchema: {
			type: "object",
			properties: {
				mailbox: { type: "string", description: "Mailbox name, default INBOX" },
				limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: `Page size, default ${DEFAULT_LIMIT}` },
				offset: { type: "integer", minimum: 0, description: "Skip this many newest messages" },
				unread_only: { type: "boolean", description: "Only messages without \\Seen" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "get_message",
		description: "Read one message: envelope, flags, decoded text body and attachment list.",
		inputSchema: {
			type: "object",
			properties: {
				mailbox: { type: "string", description: "Mailbox name, default INBOX" },
				uid: { type: "integer", minimum: 1, description: "Message UID within the mailbox" },
			},
			required: ["uid"],
			additionalProperties: false,
		},
	},
	{
		name: "search_messages",
		description: "Case-insensitive substring search over subject, from, to and cc, newest first.",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "Text to find" },
				mailbox: { type: "string", description: "Mailbox name, default INBOX" },
				limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: `Max results, default ${DEFAULT_LIMIT}` },
			},
			required: ["query"],
			additionalProperties: false,
		},
	},
	{
		name: "send_email",
		description:
			"Send a plain-text email through Cloudflare Email Sending. The From address follows the server rules: " +
			"a leading [address] in the subject, else a reply to a [To: address] mail, else DEFAULT_FROM. " +
			"A copy is filed in Sent. Returns the relay reply and Sent UID.",
		inputSchema: {
			type: "object",
			properties: {
				to: { type: "string", description: "Recipient(s), comma separated" },
				cc: { type: "string", description: "Cc recipient(s), comma separated" },
				bcc: { type: "string", description: "Bcc recipient(s), comma separated" },
				subject: { type: "string" },
				body: { type: "string", description: "Plain-text body" },
			},
			required: ["to", "subject", "body"],
			additionalProperties: false,
		},
	},
] as const;

function knownMailbox(store: Store, name: unknown): MailboxRow {
	const mb = store.mailbox(typeof name === "string" && name ? name : "INBOX");
	if (!mb) throw new Error(`no such mailbox: ${String(name)}`);
	return mb;
}

function pageSize(value: unknown, fallback = DEFAULT_LIMIT): number {
	const n = Number(value ?? fallback);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}

async function sendEmail(cfg: Config, store: Store, args: Record<string, unknown>) {
	const to = asList(args.to);
	const cc = asList(args.cc);
	const bcc = asList(args.bcc);
	const rcpts = [...to, ...cc, ...bcc];
	if (to.length === 0) throw new Error("to is required");
	if (rcpts.length > 50) throw new Error("too many recipients (max 50)");
	for (const r of rcpts) if (!ADDRESS.test(r)) throw new Error(`invalid email address: ${r}`);
	if (!cfg.cfSmtpToken) throw new Error("sending is not configured: CF_SMTP_TOKEN missing from config.env");
	const subject = String(args.subject ?? "");
	const body = String(args.body ?? "");
	const raw = composeMessage({ from: cfg.defaultFrom, to, cc, subject, body, host: cfg.mailHost });
	if (raw.byteLength > cfg.maxMessageBytes) throw new Error(`message exceeds MAX_MESSAGE_MB (${raw.byteLength} bytes)`);
	const out = prepareOutgoing(raw, cfg.defaultFrom);
	const res = await relay(cfg.cfSmtpToken, out.from, rcpts, out.data);
	if (!res.ok) throw new Error(`relay failed (${res.code}): ${res.text}`);
	let sentUid: number | null = null;
	const sent = store.mailbox("Sent");
	if (sent) sentUid = store.add(sent.id, { raw: out.data, flags: F_SEEN, internaldate: Math.floor(Date.now() / 1000) }).uid;
	return { ok: true, from: out.from, to: rcpts, subject: out.subject, relay: res.reply, sentUid };
}

async function callTool(cfg: Config, store: Store, name: string, args: Record<string, unknown>): Promise<unknown> {
	switch (name) {
		case "list_mailboxes":
			return store.mailboxes().map((mb) => {
				const c = store.counts(mb.id);
				return { name: mb.name, special: mb.special, subscribed: !!mb.subscribed, messages: c.messages, unseen: c.unseen, size: c.size };
			});
		case "list_messages": {
			const mb = knownMailbox(store, args.mailbox);
			const limit = pageSize(args.limit);
			const offset = Math.max(0, Math.floor(Number(args.offset ?? 0)) || 0);
			const unread = args.unread_only === true ? " AND (flags & 1) = 0" : "";
			const rows = store.db
				.query<MessageRow, [number, number, number]>(
					`SELECT * FROM message WHERE mailbox_id = ?${unread} ORDER BY uid DESC LIMIT ? OFFSET ?`,
				)
				.all(mb.id, limit, offset);
			return { mailbox: mb.name, total: store.counts(mb.id).messages, messages: rows.map(messageSummary) };
		}
		case "get_message": {
			const mb = knownMailbox(store, args.mailbox);
			const uid = Math.floor(Number(args.uid));
			if (!Number.isFinite(uid) || uid < 1) throw new Error("uid is required");
			const row = store.message(mb.id, uid);
			if (!row) throw new Error(`no message with uid ${uid} in ${mb.name}`);
			const raw = store.readBlob(row.blob);
			const root = rowStructure(row);
			const env: Envelope = rowEnvelope(row);
			const text = bodyText(raw, root);
			return {
				...messageSummary(row),
				replyTo: addressesText(env.replyTo),
				messageId: env.messageId,
				text: text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text,
				truncated: text.length > MAX_TEXT,
				attachments: attachmentsOf(root),
			};
		}
		case "search_messages": {
			const mb = knownMailbox(store, args.mailbox);
			const q = String(args.query ?? "").trim();
			if (!q) throw new Error("query is required");
			const limit = pageSize(args.limit);
			const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
			const rows = store.db
				.query<MessageRow, [number, string, string, string, string, number]>(
					`SELECT * FROM message WHERE mailbox_id = ?
					 AND (h_subject LIKE ? ESCAPE '\\' OR h_from LIKE ? ESCAPE '\\' OR h_to LIKE ? ESCAPE '\\' OR h_cc LIKE ? ESCAPE '\\')
					 ORDER BY uid DESC LIMIT ?`,
				)
				.all(mb.id, like, like, like, like, limit);
			return { mailbox: mb.name, query: q, messages: rows.map(messageSummary) };
		}
		case "send_email":
			return sendEmail(cfg, store, args);
	}
	throw new RpcError(-32602, `unknown tool: ${name}`);
}

// ---------------------------------------------------------------- JSON-RPC

class RpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
	}
}

interface Request {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
}

function write(message: unknown): void {
	process.stdout.write(JSON.stringify(message) + "\n");
}

async function dispatch(cfg: Config, store: Store, method: string, params: Record<string, unknown>): Promise<unknown> {
	switch (method) {
		case "initialize": {
			const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
			return {
				protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[VERSIONS.length - 1],
				capabilities: { tools: {} },
				serverInfo: { name: "mailbridge", version: "0.1.0" },
				instructions:
					"Read mail stored by mailbridge and send mail through Cloudflare Email Sending. " +
					"Call send_email only when the user explicitly asks to send.",
			};
		}
		case "ping":
			return {};
		case "tools/list":
			return { tools: TOOLS };
		case "tools/call": {
			const name = String(params.name ?? "");
			const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
			try {
				const result = await callTool(cfg, store, name, args);
				return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
			} catch (e) {
				if (e instanceof RpcError) throw e;
				return { content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : e}` }], isError: true };
			}
		}
		case "resources/list":
			return { resources: [] };
		case "prompts/list":
			return { prompts: [] };
		case "logging/setLevel":
			return {};
	}
	throw new RpcError(-32601, `method not found: ${method}`);
}

function serve(): void {
	const cfg = loadConfig();
	const store = new Store(cfg.dataDir);
	log(`data dir ${cfg.dataDir}, ${store.mailboxes().length} mailbox(es)`);

	let queue: Promise<void> = Promise.resolve();
	const handle = async (line: string): Promise<void> => {
		let req: Request;
		try {
			req = JSON.parse(line) as Request;
		} catch {
			write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
			return;
		}
		if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
			if (req && req.id !== undefined) write({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32600, message: "invalid request" } });
			return;
		}
		const id = req.id;
		const notification = id === undefined || id === null;
		try {
			const result = await dispatch(cfg, store, req.method, req.params ?? {});
			if (!notification) write({ jsonrpc: "2.0", id, result });
		} catch (e) {
			if (notification) return;
			const code = e instanceof RpcError ? e.code : -32603;
			const message = e instanceof Error ? e.message : String(e);
			write({ jsonrpc: "2.0", id, error: { code, message } });
		}
	};

	let buf = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		buf += chunk;
		let index: number;
		while ((index = buf.indexOf("\n")) !== -1) {
			const line = buf.slice(0, index).trim();
			buf = buf.slice(index + 1);
			if (!line) continue;
			queue = queue.then(() => handle(line)).catch((e) => log("handler error", e));
		}
	});
	process.stdin.on("end", () => {
		void queue.then(() => process.exit(0));
	});
}

if (import.meta.main) serve();
