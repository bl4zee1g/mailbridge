import { connect } from "node:tls";
import { Conn } from "./net.ts";

export type RelayResult = { ok: true; reply: string } | { ok: false; code: number; text: string };

const CF_HOST = "smtp.mx.cloudflare.net";

async function reply(c: Conn): Promise<{ code: number; text: string }> {
	let text = "";
	for (;;) {
		const l = await c.readLine();
		if (l === null) return { code: 421, text: "connection closed by Cloudflare" };
		const s = l.toString("latin1");
		text += (text ? "\n" : "") + s.slice(4);
		if (s[3] !== "-") return { code: Number(s.slice(0, 3)) || 451, text };
	}
}

/** Relays an already-received message verbatim through Cloudflare Email Service SMTP (implicit TLS, port 465). */
export async function relay(token: string, from: string, rcpts: string[], data: Buffer): Promise<RelayResult> {
	const socket = connect({ host: CF_HOST, port: 465, servername: CF_HOST });
	const c = new Conn(socket, CF_HOST, 330_000);
	const fail = (r: { code: number; text: string }): RelayResult => {
		c.destroy();
		return { ok: false, code: r.code, text: r.text };
	};
	try {
		let r = await reply(c);
		if (r.code !== 220) return fail(r);
		const cmd = async (line: string, ok: number) => {
			await c.write(line + "\r\n");
			r = await reply(c);
			return r.code === ok ? null : r;
		};
		let bad = await cmd("EHLO mailbridge.local", 250);
		if (bad) return fail(bad);
		const auth = Buffer.from(`\0api_token\0${token}`).toString("base64");
		bad = await cmd(`AUTH PLAIN ${auth}`, 235);
		if (bad) return fail(bad);
		bad = await cmd(`MAIL FROM:<${from}>`, 250);
		if (bad) return fail(bad);
		for (const to of rcpts) {
			bad = await cmd(`RCPT TO:<${to}>`, 250);
			if (bad) return fail(bad);
		}
		bad = await cmd("DATA", 354);
		if (bad) return fail(bad);
		// dot-stuff + terminate
		const stuffed = data.toString("latin1").replace(/(^|\n)\./g, "$1..");
		const tail = stuffed.endsWith("\r\n") ? "" : "\r\n";
		await c.write(Buffer.from(stuffed + tail + ".\r\n", "latin1"));
		r = await reply(c);
		if (r.code !== 250) return fail(r);
		await c.write("QUIT\r\n");
		c.end();
		return { ok: true, reply: r.text };
	} catch (e) {
		return fail({ code: 451, text: e instanceof Error ? e.message : String(e) });
	}
}
