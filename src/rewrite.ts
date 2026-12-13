import { decodeWords } from "./mime.ts";

/**
 * Header rewriting for mailbridge:
 *  - incoming: `Subject: foo` becomes `Subject: [To: <address it was sent to>] foo`
 *  - outgoing: the subject picks the sender (`[a@b.c] foo` or the `[To: a@b.c]` tag of a reply) and the tags are stripped again.
 * Only the header block is touched; the body is passed through byte for byte.
 */

interface Header {
	name: string;
	/** raw header incl. folding, without the trailing line break */
	text: string;
}

interface Split {
	headers: Header[];
	/** blank line separating headers and body, exactly as in the message */
	sep: string;
	eol: string;
	body: Buffer;
}

function split(raw: Buffer): Split {
	const crlf = raw.indexOf("\r\n\r\n");
	const lf = raw.indexOf("\n\n");
	let at: number;
	let sep: string;
	if (crlf !== -1 && (lf === -1 || crlf < lf)) {
		at = crlf;
		sep = "\r\n\r\n";
	} else if (lf !== -1) {
		at = lf;
		sep = "\n\n";
	} else {
		at = raw.length;
		sep = "";
	}
	const eol = sep.startsWith("\r") || (!sep && raw.includes("\r\n")) ? "\r\n" : "\n";
	const headers: Header[] = [];
	for (const line of raw.subarray(0, at).toString("latin1").split(/\r?\n/)) {
		const last = headers[headers.length - 1];
		if (/^[ \t]/.test(line) && last) last.text += eol + line;
		else headers.push({ name: line.slice(0, Math.max(line.indexOf(":"), 0)).trim().toLowerCase(), text: line });
	}
	return { headers, sep: sep || eol + eol, eol, body: raw.subarray(at + sep.length) };
}

function find(p: Split, name: string): Header | undefined {
	return p.headers.find((h) => h.name === name);
}

/** Unfolded header value as a binary string, or "" */
function value(h: Header | undefined): string {
	if (!h) return "";
	return h.text.slice(h.text.indexOf(":") + 1).replace(/\r?\n[ \t]+/g, " ").trim();
}

function set(p: Split, name: string, text: string): void {
	const h = find(p, name.toLowerCase());
	if (h) h.text = text;
	else p.headers.push({ name: name.toLowerCase(), text });
}

/** RFC 2047 / folding: plain ASCII stays readable, anything else becomes UTF-8 encoded words (<= 75 chars each). */
export function encodeSubject(subject: string, eol: string): string {
	if (/^[\x20-\x7e]*$/.test(subject)) {
		const words = subject.split(" ");
		const lines: string[] = [];
		let cur = "Subject:";
		for (const w of words) {
			if (cur.length + 1 + w.length > 76 && cur !== "Subject:") {
				lines.push(cur);
				cur = " " + w;
			} else cur += (cur === "Subject:" && !w ? "" : " ") + w;
		}
		lines.push(cur);
		return lines.join(eol);
	}
	const chunks: Buffer[] = [];
	let cur: number[] = [];
	for (const ch of subject) {
		const b = Buffer.from(ch, "utf8");
		if (cur.length + b.length > 45) {
			chunks.push(Buffer.from(cur));
			cur = [];
		}
		cur.push(...b);
	}
	if (cur.length) chunks.push(Buffer.from(cur));
	return "Subject: " + chunks.map((c) => `=?UTF-8?B?${c.toString("base64")}?=`).join(eol + " ");
}

function decodedSubject(p: Split): string {
	return decodeWords(value(find(p, "subject")));
}

/** Prefixes the subject with `[To: <to>]`. */
export function tagSubject(raw: Buffer, to: string): Buffer {
	const p = split(raw);
	const cur = decodedSubject(p);
	set(p, "subject", encodeSubject(`[To: ${to}]${cur ? " " + cur : ""}`, p.eol));
	return Buffer.concat([Buffer.from(p.headers.map((h) => h.text).join(p.eol), "latin1"), Buffer.from(p.sep, "latin1"), p.body]);
}

const ADDR = String.raw`[^\s\[\]<>@,;:]+@[^\s\[\]<>@,;:]+`;
const EXPLICIT = new RegExp(String.raw`^\s*\[(${ADDR})\]\s*`);
const TO_TAG = new RegExp(String.raw`\[To:\s*(${ADDR})\]\s*`, "gi");
const REPLY_PREFIXES = /^((?:re|aw):\s*)(?:(?:re|aw):\s*)+/i;

export interface Outgoing {
	from: string;
	data: Buffer;
	subject: string;
}

/**
 * Decides the sender of an outgoing message and cleans the subject:
 *   1. `[addr] subject`          -> sender addr
 *   2. `Re: [To: addr] subject`  -> sender addr (a reply to a tagged message is sent from the address it was sent to)
 *   3. otherwise                 -> `defaultFrom`
 * Both tags are removed from the subject; From (address only, display name kept) is rewritten to the chosen sender.
 */
export function prepareOutgoing(raw: Buffer, defaultFrom: string): Outgoing {
	const p = split(raw);
	const original = decodedSubject(p);
	let subject = original;
	let explicit: string | null = null;
	const m = subject.match(EXPLICIT);
	if (m) {
		explicit = m[1]!;
		subject = subject.slice(m[0].length);
	}
	let tagged: string | null = null;
	subject = subject.replace(TO_TAG, (_all, a: string) => {
		tagged ??= a;
		return "";
	});
	if (subject !== original) {
		subject = subject.replace(REPLY_PREFIXES, "$1").trim();
		set(p, "subject", encodeSubject(subject, p.eol));
	}
	const from = (explicit ?? tagged ?? defaultFrom).toLowerCase();

	const fromHeader = find(p, "from");
	const current = value(fromHeader);
	const angle = current.match(/<([^<>]*)>/);
	if ((angle ? angle[1]! : current).trim().toLowerCase() !== from) {
		set(p, "from", `From: ${angle ? current.replace(/<[^<>]*>/, `<${from}>`) : from}`);
	}
	return { from, data: Buffer.concat([Buffer.from(p.headers.map((h) => h.text).join(p.eol), "latin1"), Buffer.from(p.sep, "latin1"), p.body]), subject };
}
