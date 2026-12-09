import type { Conn } from "./net.ts";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
	dataDir: string;
	mailHost: string;
	user: string;
	passwordHash: string;
	cfApiUrl: string;
	cfApiToken: string;
	cfSmtpToken: string;
	pollSeconds: number;
	imapPort: number;
	smtpPort: number;
	httpPort: number;
	/** concurrent connections allowed per source IP / across all listeners */
	maxConnPerIp: number;
	maxConnTotal: number;
	/** a connection must authenticate within this many seconds or it is dropped */
	preAuthSeconds: number;
	/** largest accepted message (SMTP submission and IMAP APPEND) */
	maxMessageBytes: number;
	/** externally visible ports advertised in autoconfig (router may map 993 -> imapPort) */
	publicImapPort: number;
	publicSmtpPort: number;
	/** sender used when the subject of an outgoing mail does not name one */
	defaultFrom: string;
	/** inbound envelope recipients kept in INBOX; anything else is filed to Trash, already read */
	importantAddresses: Set<string>;
	/** TRASH_SUBJECTS: case-insensitive substrings; matching mail goes to Trash, already read, whatever the recipient */
	trashSubjects: string[];
	tlsCert: string;
	tlsKey: string;
	/** Dev/test only: plaintext listeners bound to 127.0.0.1 */
	plain: boolean;
}

function loadEnvFile(path: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!existsSync(path)) return out;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
		if (!m) continue;
		let v = m[2]!;
		if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
		out[m[1]!] = v;
	}
	return out;
}

/** PRIVATE_ADDRESSES: comma or whitespace separated, matched case-insensitively. */
export function parseAddressList(value: string): Set<string> {
	return new Set(
		value
			.split(/[\s,]+/)
			.map((a) => a.trim().toLowerCase())
			.filter(Boolean),
	);
}

/** TRASH_SUBJECTS: comma separated substrings, matched case-insensitively. */
export function parseSubjectList(value: string): string[] {
	return value
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
}

export function loadConfig(): Config {
	const dataDir = process.env.MAIL_DATA ?? join(homedir(), "data/mail");
	const env = { ...loadEnvFile(join(dataDir, "config.env")), ...process.env };
	const need = (k: string): string => {
		const v = env[k];
		if (!v) throw new Error(`missing ${k} (set it in ${join(dataDir, "config.env")})`);
		return v;
	};
	const num = (k: string, d: number) => Number(env[k] ?? d);
	const mailHost = need("MAIL_HOST");
	// certbot lineage = the mail host's parent domain (mail.example.com -> example.com); override with TLS_CERT/TLS_KEY
	const lineage = mailHost.split(".").slice(1).join(".");
	return {
		dataDir,
		mailHost,
		user: need("MAIL_USER"),
		passwordHash: need("MAIL_PASSWORD_HASH"),
		cfApiUrl: need("CF_API_URL").replace(/\/$/, ""),
		cfApiToken: need("CF_API_TOKEN"),
		cfSmtpToken: env.CF_SMTP_TOKEN ?? "",
		defaultFrom: need("DEFAULT_FROM").toLowerCase(),
		importantAddresses: parseAddressList(env.PRIVATE_ADDRESSES ?? ""),
		trashSubjects: parseSubjectList(env.TRASH_SUBJECTS ?? ""),
		pollSeconds: num("POLL_SECONDS", 10),
		imapPort: num("IMAP_PORT", 1993),
		smtpPort: num("SMTP_PORT", 1465),
		httpPort: num("HTTP_PORT", 1341),
		maxConnPerIp: num("MAX_CONN_PER_IP", 20),
		maxConnTotal: num("MAX_CONN_TOTAL", 200),
		preAuthSeconds: num("PREAUTH_TIMEOUT_SECONDS", 30),
		maxMessageBytes: num("MAX_MESSAGE_MB", 25) * 1024 * 1024,
		publicImapPort: num("PUBLIC_IMAP_PORT", 993),
		publicSmtpPort: num("PUBLIC_SMTP_PORT", 465),
		tlsCert: env.TLS_CERT ?? `/etc/letsencrypt/live/${lineage}/fullchain.pem`,
		tlsKey: env.TLS_KEY ?? `/etc/letsencrypt/live/${lineage}/privkey.pem`,
		plain: env.PLAIN_DEV === "1",
	};
}

/** Single-account auth with per-IP brute force throttling. */
export class Auth {
	private fails = new Map<string, { n: number; until: number }>();

	constructor(private cfg: Config) {}

	/** The only valid username is MAIL_USER (e.g. admin@example.com). */
	async login(c: Conn, user: string, pass: string): Promise<boolean> {
		const ip = c.ip;
		const now = Date.now();
		const f = this.fails.get(ip);
		if (f && f.until > now) {
			console.warn(`[auth] failed login from ${ip} (blocked)`);
			c.loginFailed();
			return false;
		}
		const userOk = user.toLowerCase() === this.cfg.user.toLowerCase();
		const passOk = await Bun.password.verify(pass, this.cfg.passwordHash).catch(() => false);
		if (userOk && passOk) {
			this.fails.delete(ip);
			c.authenticated();
			return true;
		}
		const n = (f?.n ?? 0) + 1;
		this.fails.set(ip, { n, until: n >= 5 ? now + 15 * 60_000 : 0 });
		console.warn(`[auth] failed login from ${ip}`);
		if (n >= 5) console.warn(`[auth] ${ip} blocked for 15 min after ${n} failed logins`);
		await Bun.sleep(Math.min(n, 5) * 400);
		c.loginFailed();
		return false;
	}
}
