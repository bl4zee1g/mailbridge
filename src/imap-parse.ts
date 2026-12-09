/** IMAP command tokenizer and small protocol helpers. Strings are "binary strings" (latin1). */

export type Tok = { k: "atom"; v: string } | { k: "str"; v: string } | { k: "list"; v: Tok[] };

export class ImapError extends Error {
	constructor(
		readonly kind: "NO" | "BAD",
		message: string,
		readonly code?: string,
	) {
		super(message);
	}
}

export function tokenize(s: string, lits: string[]): Tok[] {
	let i = 0;
	const parseList = (close: boolean): Tok[] => {
		const out: Tok[] = [];
		while (i < s.length) {
			const c = s[i]!;
			if (c === " ") {
				i++;
			} else if (c === ")") {
				if (!close) throw new ImapError("BAD", "unexpected )");
				i++;
				return out;
			} else if (c === "(") {
				i++;
				out.push({ k: "list", v: parseList(true) });
			} else if (c === '"') {
				i++;
				let v = "";
				while (i < s.length && s[i] !== '"') {
					if (s[i] === "\\" && i + 1 < s.length) i++;
					v += s[i++];
				}
				if (i >= s.length) throw new ImapError("BAD", "unterminated string");
				i++;
				out.push({ k: "str", v });
			} else if (c === "\x01") {
				const end = s.indexOf("\x01", i + 1);
				out.push({ k: "str", v: lits[Number(s.slice(i + 1, end))] ?? "" });
				i = end + 1;
			} else {
				let v = "";
				while (i < s.length && s[i] !== " " && s[i] !== "(" && s[i] !== ")") {
					if (s[i] === "[") {
						// BODY[...] sections may contain spaces, parens and quotes
						const end = s.indexOf("]", i);
						if (end === -1) throw new ImapError("BAD", "unterminated [");
						v += s.slice(i, end + 1);
						i = end + 1;
					} else v += s[i++];
				}
				out.push({ k: "atom", v });
			}
		}
		if (close) throw new ImapError("BAD", "unterminated list");
		return out;
	};
	return parseList(false);
}

export const utf8 = (binary: string): string => Buffer.from(binary, "latin1").toString("utf8");

/** string token or atom as text */
export function text(t: Tok | undefined): string {
	if (!t || t.k === "list") throw new ImapError("BAD", "missing argument");
	return t.v;
}

// ---------- modified UTF-7 mailbox names ----------

export function mutf7Decode(s: string): string {
	return s.replace(/&([^-]*)-/g, (_m, b64: string) => {
		if (b64 === "") return "&";
		const buf = Buffer.from(b64.replace(/,/g, "/"), "base64");
		let out = "";
		for (let i = 0; i + 1 < buf.length; i += 2) out += String.fromCharCode(buf.readUInt16BE(i));
		return out;
	});
}

export function mutf7Encode(s: string): string {
	let out = "";
	let run = "";
	const flush = () => {
		if (!run) return;
		const buf = Buffer.alloc(run.length * 2);
		for (let i = 0; i < run.length; i++) buf.writeUInt16BE(run.charCodeAt(i), i * 2);
		out += "&" + buf.toString("base64").replace(/=+$/, "").replace(/\//g, ",") + "-";
		run = "";
	};
	for (const ch of s) {
		const code = ch.codePointAt(0)!;
		if (code >= 0x20 && code <= 0x7e) {
			flush();
			out += ch === "&" ? "&-" : ch;
		} else run += ch;
	}
	flush();
	return out;
}

// ---------- sequence sets ----------

/** Returns a predicate for "1:5,8,10:*" where `max` replaces `*`. */
export function seqSet(spec: string, max: number): (n: number) => boolean {
	const ranges: [number, number][] = [];
	for (const part of spec.split(",")) {
		const m = part.match(/^(\d+|\*)(?::(\d+|\*))?$/);
		if (!m) throw new ImapError("BAD", "invalid sequence set");
		const a = m[1] === "*" ? max : Number(m[1]);
		const b = m[2] === undefined ? a : m[2] === "*" ? max : Number(m[2]);
		ranges.push([Math.min(a, b), Math.max(a, b)]);
	}
	return (n) => ranges.some(([lo, hi]) => n >= lo && n <= hi);
}

// ---------- dates ----------

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "1-Feb-2024" -> unix seconds of 00:00 UTC */
export function parseSearchDate(s: string): number {
	const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
	const mon = m ? MONTHS.indexOf(m[2]!.toLowerCase()) : -1;
	if (!m || mon === -1) throw new ImapError("BAD", "invalid date");
	return Date.UTC(Number(m[3]), mon, Number(m[1])) / 1000;
}

/** "17-Jul-1996 02:44:25 -0700" -> unix seconds */
export function parseInternalDate(s: string): number | null {
	const m = s.trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d\d):(\d\d):(\d\d) ([+-])(\d\d)(\d\d)$/);
	const mon = m ? MONTHS.indexOf(m[2]!.toLowerCase()) : -1;
	if (!m || mon === -1) return null;
	const utc = Date.UTC(Number(m[3]), mon, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) / 1000;
	const off = (Number(m[8]) * 3600 + Number(m[9]) * 60) * (m[7] === "-" ? -1 : 1);
	return utc - off;
}

export function formatInternalDate(unix: number): string {
	const d = new Date(unix * 1000);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(d.getUTCDate())}-${MONTH_NAMES[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}
