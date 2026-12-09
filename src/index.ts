import { createServer as createTcp, type Server as TcpServer, type Socket } from "node:net";
import { createServer as createTls, type SecureContext, createSecureContext } from "node:tls";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { Duplex } from "node:stream";
import { Auth, loadConfig } from "./config.ts";
import { Store } from "./store.ts";
import { Ingest } from "./ingest.ts";
import { handleImap } from "./imap.ts";
import { handleSmtp } from "./smtp.ts";
import { startAutoconfig } from "./autoconfig.ts";

const cfg = loadConfig();
const store = new Store(cfg.dataDir);
const auth = new Auth(cfg);

console.log(`[mailbridge] data dir ${cfg.dataDir}, mail host ${cfg.mailHost}`);

// ---- listeners (TLS certs are re-read when they change, e.g. after a certbot renewal) ----

type Handler = (socket: Duplex, ip: string) => void;

let ctx: SecureContext | null = null;
let ctxMtime = 0;

function reloadCert(): void {
	try {
		if (!existsSync(cfg.tlsCert) || !existsSync(cfg.tlsKey)) return;
		const m = Math.max(statSync(cfg.tlsCert).mtimeMs, statSync(cfg.tlsKey).mtimeMs);
		if (m === ctxMtime) return;
		ctx = createSecureContext({ cert: readFileSync(cfg.tlsCert), key: readFileSync(cfg.tlsKey) });
		ctxMtime = m;
		console.log("[tls] certificate (re)loaded");
	} catch (e) {
		console.error(`[tls] cannot load ${cfg.tlsCert} / ${cfg.tlsKey}: ${e instanceof Error ? e.message : e}`);
	}
}

// ---- connection caps: per source IP and total, counted from the raw TCP accept (so half-open TLS handshakes count too) ----

const perIp = new Map<string, number>();
let totalConns = 0;

function admit(raw: Socket): void {
	const ip = raw.remoteAddress ?? "?";
	const n = perIp.get(ip) ?? 0;
	if (n >= cfg.maxConnPerIp || totalConns >= cfg.maxConnTotal) {
		console.warn(`[net] ${ip} connection refused (limit: ${n} from this ip, ${totalConns} total)`);
		raw.destroy();
		return;
	}
	perIp.set(ip, n + 1);
	totalConns++;
	raw.once("close", () => {
		totalConns--;
		const left = (perIp.get(ip) ?? 1) - 1;
		if (left > 0) perIp.set(ip, left);
		else perIp.delete(ip);
	});
}

const listening = new Map<string, TcpServer>();

function listen(name: string, port: number, handler: Handler): void {
	if (listening.has(name)) return;
	let server: TcpServer;
	if (cfg.plain) {
		server = createTcp((s: Socket) => handler(s, s.remoteAddress ?? "?"));
	} else {
		if (!ctx) return;
		server = createTls({ handshakeTimeout: 10_000, SNICallback: (_host, cb) => cb(null, ctx!) }, (s) => handler(s, s.remoteAddress ?? "?"));
		// scanners speaking plaintext to a TLS port: just drop them
		server.on("tlsClientError", (_e, s) => s.destroy());
	}
	server.on("connection", admit);
	server.on("error", (e) => {
		console.error(`[${name}] ${e.message}`);
		listening.delete(name);
	});
	server.listen(port, cfg.plain ? "127.0.0.1" : "0.0.0.0", () => console.log(`[${name}] listening on ${port}${cfg.plain ? " (PLAINTEXT dev)" : " (implicit TLS)"}`));
	listening.set(name, server);
}

function ensureListeners(): void {
	reloadCert();
	if (!cfg.plain && !ctx) {
		console.warn(`[tls] no certificate at ${cfg.tlsCert} yet; IMAP/SMTP not listening (ingest still runs)`);
		return;
	}
	listen("imap", cfg.imapPort, (s, ip) => handleImap(s, ip, cfg, auth, store));
	listen("smtp", cfg.smtpPort, (s, ip) => handleSmtp(s, ip, cfg, auth));
}

ensureListeners();
setInterval(ensureListeners, 60_000);

startAutoconfig(cfg);
new Ingest(cfg, store).start();
