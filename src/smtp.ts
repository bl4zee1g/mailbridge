import type { Duplex } from "node:stream";
import { Auth, type Config } from "./config.ts";
import { Conn } from "./net.ts";
import { relay } from "./relay.ts";
import { prepareOutgoing } from "./rewrite.ts";

/** Authenticated SMTP submission: accepts mail from any client and relays it through Cloudflare. */
export function handleSmtp(socket: Duplex, ip: string, cfg: Config, auth: Auth): void {
	const c = new Conn(socket, ip, 10 * 60_000, cfg.preAuthSeconds * 1000);
	void session(c, cfg, auth).catch((e) => {
		console.error("[smtp] session error", e);
		c.destroy();
	});
}

function parseAddr(arg: string, kw: "FROM" | "TO"): string | null {
	const m = arg.match(new RegExp(`^${kw}:\\s*<([^<>]*)>`, "i"));
	return m ? m[1]! : null;
}

async function session(c: Conn, cfg: Config, auth: Auth): Promise<void> {
	let authed = false;
	let from: string | null = null;
	let rcpts: string[] = [];
	const reset = () => {
		from = null;
		rcpts = [];
	};
	await c.write(`220 ${cfg.mailHost} ESMTP mailbridge\r\n`);

	const checkLogin = async (user: string, pass: string): Promise<boolean> => {
		authed = await auth.login(c, user, pass);
		await c.write(authed ? "235 2.7.0 Authentication successful\r\n" : "535 5.7.8 Authentication failed\r\n");
		return authed;
	};

	for (;;) {
		const raw = await c.readLine(4096);
		if (raw === null) return;
		const line = raw.toString("latin1");
		const sp = line.indexOf(" ");
		const verb = (sp === -1 ? line : line.slice(0, sp)).toUpperCase();
		const arg = sp === -1 ? "" : line.slice(sp + 1).trim();

		switch (verb) {
			case "EHLO":
				await c.write(`250-${cfg.mailHost}\r\n250-AUTH PLAIN LOGIN\r\n250-SIZE ${cfg.maxMessageBytes}\r\n250-8BITMIME\r\n250-ENHANCEDSTATUSCODES\r\n250 SMTPUTF8\r\n`);
				reset();
				break;
			case "HELO":
				await c.write(`250 ${cfg.mailHost}\r\n`);
				reset();
				break;
			case "AUTH": {
				const [mech, initial] = arg.split(/\s+/);
				if (mech?.toUpperCase() === "PLAIN") {
					let b64 = initial;
					if (!b64) {
						await c.write("334 \r\n");
						const l = await c.readLine(4096);
						if (l === null) return;
						b64 = l.toString("latin1");
					}
					const [, user = "", pass = ""] = Buffer.from(b64, "base64").toString("utf8").split("\0");
					await checkLogin(user, pass);
				} else if (mech?.toUpperCase() === "LOGIN") {
					let userB64 = initial;
					if (!userB64) {
						await c.write("334 VXNlcm5hbWU6\r\n");
						const l = await c.readLine(4096);
						if (l === null) return;
						userB64 = l.toString("latin1");
					}
					await c.write("334 UGFzc3dvcmQ6\r\n");
					const p = await c.readLine(4096);
					if (p === null) return;
					await checkLogin(Buffer.from(userB64, "base64").toString("utf8"), Buffer.from(p.toString("latin1"), "base64").toString("utf8"));
				} else await c.write("504 5.5.4 Unrecognized authentication type\r\n");
				break;
			}
			case "MAIL": {
				if (!authed) {
					await c.write("530 5.7.0 Authentication required\r\n");
					break;
				}
				const addr = parseAddr(arg, "FROM");
				if (addr === null) {
					await c.write("501 5.1.7 Bad sender address syntax\r\n");
					break;
				}
				const size = Number(arg.match(/\bSIZE=(\d+)/i)?.[1] ?? 0);
				if (size > cfg.maxMessageBytes) {
					await c.write("552 5.3.4 Message size exceeds limit\r\n");
					break;
				}
				reset();
				from = addr;
				await c.write("250 2.1.0 Ok\r\n");
				break;
			}
			case "RCPT": {
				if (!authed) {
					await c.write("530 5.7.0 Authentication required\r\n");
					break;
				}
				const addr = parseAddr(arg, "TO");
				if (from === null) await c.write("503 5.5.1 Need MAIL first\r\n");
				else if (!addr || !addr.includes("@")) await c.write("501 5.1.3 Bad recipient address syntax\r\n");
				else if (rcpts.length >= 50) await c.write("452 4.5.3 Too many recipients\r\n");
				else {
					rcpts.push(addr);
					await c.write("250 2.1.5 Ok\r\n");
				}
				break;
			}
			case "DATA": {
				if (from === null || rcpts.length === 0) {
					await c.write("503 5.5.1 Need MAIL and RCPT first\r\n");
					break;
				}
				await c.write("354 End data with <CR><LF>.<CR><LF>\r\n");
				const body = await c.readDotTerminated(cfg.maxMessageBytes);
				if (body === null) return;
				if (body.tooBig) {
					await c.write("552 5.3.4 Message too big\r\n");
					reset();
					break;
				}
				if (!cfg.cfSmtpToken) {
					await c.write("451 4.3.0 Sending not configured (CF_SMTP_TOKEN missing)\r\n");
					reset();
					break;
				}
				// sender comes from the subject ("[a@b.c] subject" / reply to a "[To: a@b.c]" mail), else DEFAULT_FROM; tags are stripped
				const out = prepareOutgoing(body.data, cfg.defaultFrom);
				const res = await relay(cfg.cfSmtpToken, out.from, rcpts, out.data);
				if (res.ok) {
					console.log(`[smtp] relayed ${out.from} -> ${rcpts.join(", ")}: ${res.reply}`);
					await c.write(`250 2.0.0 Ok ${res.reply}\r\n`);
				} else {
					console.error(`[smtp] relay failed ${out.from} -> ${rcpts.join(", ")}: ${res.code} ${res.text}`);
					const code = res.code >= 500 ? 554 : 451;
					await c.write(`${code} ${code === 554 ? "5.7.1" : "4.3.0"} Cloudflare: ${res.text.replace(/\s+/g, " ")}\r\n`);
				}
				reset();
				break;
			}
			case "RSET":
				reset();
				await c.write("250 2.0.0 Ok\r\n");
				break;
			case "NOOP":
				await c.write("250 2.0.0 Ok\r\n");
				break;
			case "VRFY":
				await c.write("252 2.5.2 Cannot VRFY\r\n");
				break;
			case "QUIT":
				await c.write("221 2.0.0 Bye\r\n");
				c.end();
				return;
			case "STARTTLS":
				await c.write("502 5.5.1 TLS is already active; use port 465\r\n");
				break;
			default:
				await c.write("500 5.5.1 Command not recognized\r\n");
		}
	}
}
