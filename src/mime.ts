/**
 * Minimal, tolerant RFC 5322 / MIME structure parser.
 *
 * All header text is handled as "binary strings" (latin1) so that bytes round-trip
 * unchanged onto the IMAP wire. Use decodeWords() to get real unicode for searching.
 */

export interface Addr {
	name: string | null;
	mailbox: string | null;
	host: string | null;
}

export interface Envelope {
	date: string | null;
	subject: string | null;
	from: Addr[];
	sender: Addr[];
	replyTo: Addr[];
	to: Addr[];
	cc: Addr[];
	bcc: Addr[];
	inReplyTo: string | null;
	messageId: string | null;
}

export interface Part {
	hs: number; // header start
	he: number; // header end == body start (includes the blank separator line)
	be: number; // body end
	type: string; // upper-case
	subtype: string; // upper-case
	params: [string, string][];
	id: string | null;
	desc: string | null;
	enc: string;
	size: number;
	lines: number;
	md5: string | null;
	disposition: { type: string; params: [string, string][] } | null;
	language: string | null;
	location: string | null;
	children?: Part[]; // multipart children, or [embedded message] for message/rfc822
	envelope?: Envelope; // message/rfc822 only
}

export interface Parsed {
	root: Part;
	envelope: Envelope;
	search: {
		from: string;
		to: string;
		cc: string;
		bcc: string;
		subject: string;
		sentDate: number; // unix seconds, 0 if unparsable
		messageId: string;
	};
}

const bin = (b: Uint8Array, s: number, e: number) => Buffer.from(b.buffer, b.byteOffset + s, e - s).toString("latin1");

// ---------- header handling ----------

type Headers = Map<string, string[]>;

function findHeaderEnd(raw: Uint8Array, start: number, end: number): { hend: number; bstart: number } {
	// returns end of header text (exclusive of the blank line) and body start
	let i = start;
	if (raw[i] === 0x0d && raw[i + 1] === 0x0a) return { hend: start, bstart: start + 2 };
	if (raw[i] === 0x0a) return { hend: start, bstart: start + 1 };
	while (i < end) {
		const nl = raw.indexOf(0x0a, i);
		if (nl === -1 || nl >= end) return { hend: end, bstart: end };
		const next = nl + 1;
		if (raw[next] === 0x0a) return { hend: next, bstart: next + 1 };
		if (raw[next] === 0x0d && raw[next + 1] === 0x0a) return { hend: next, bstart: next + 2 };
		i = next;
	}
	return { hend: end, bstart: end };
}

export function parseHeaders(text: string): Headers {
	const h: Headers = new Map();
	const unfolded = text.replace(/\r?\n[ \t]+/g, " ");
	for (const line of unfolded.split(/\r?\n/)) {
		const c = line.indexOf(":");
		if (c <= 0) continue;
		const name = line.slice(0, c).trim().toLowerCase();
		const value = line.slice(c + 1).trim();
		const arr = h.get(name);
		if (arr) arr.push(value);
		else h.set(name, [value]);
	}
	return h;
}

const first = (h: Headers, n: string) => h.get(n)?.[0] ?? null;

function splitTop(s: string, sep: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quote = false;
	let depth = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s[i]!;
		if (quote) {
			cur += c;
			if (c === "\\" && i + 1 < s.length) cur += s[++i];
			else if (c === '"') quote = false;
			continue;
		}
		if (c === '"') quote = true;
		else if (c === "(") depth++;
		else if (c === ")" && depth) depth--;
		if (c === sep && depth === 0) {
			out.push(cur);
			cur = "";
		} else cur += c;
	}
	out.push(cur);
	return out;
}

function parseValueParams(v: string | null): { value: string; params: [string, string][] } {
	if (!v) return { value: "", params: [] };
	const parts = splitTop(v, ";");
	const value = parts.shift()!.trim();
	const params: [string, string][] = [];
	for (const p of parts) {
		const eq = p.indexOf("=");
		if (eq <= 0) continue;
		const k = p.slice(0, eq).trim().toUpperCase();
		let val = p.slice(eq + 1).trim();
		if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) val = val.slice(1, -1).replace(/\\(.)/g, "$1");
		if (k) params.push([k, val]);
	}
	return { value, params };
}

const getParam = (params: [string, string][], k: string) => params.find(([n]) => n === k)?.[1];

// ---------- addresses ----------

function stripComments(s: string): { text: string; comment: string | null } {
	let out = "";
	let comment: string | null = null;
	let quote = false;
	let depth = 0;
	let cur = "";
	for (let i = 0; i < s.length; i++) {
		const c = s[i]!;
		if (quote) {
			out += c;
			if (c === "\\" && i + 1 < s.length) out += s[++i];
			else if (c === '"') quote = false;
			continue;
		}
		if (depth === 0 && c === '"') {
			quote = true;
			out += c;
		} else if (c === "(") {
			if (depth++ === 0) cur = "";
			else cur += c;
		} else if (c === ")" && depth) {
			if (--depth === 0) comment = comment ?? cur;
			else cur += c;
		} else if (depth) cur += c;
		else out += c;
	}
	return { text: out, comment };
}

const unquote = (s: string) => {
	s = s.trim();
	if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) return s.slice(1, -1).replace(/\\(.)/g, "$1");
	return s;
};

export function parseAddressList(input: string | null): Addr[] {
	if (!input) return [];
	const out: Addr[] = [];
	// groups: "name: a, b;"
	const items = splitTopAddr(input);
	for (const it of items) {
		if (it.group !== undefined) {
			out.push({ name: null, mailbox: it.group, host: null });
			continue;
		}
		if (it.endGroup) {
			out.push({ name: null, mailbox: null, host: null });
			continue;
		}
		const a = parseOne(it.text!);
		if (a) out.push(a);
	}
	return out;
}

interface AddrItem {
	text?: string;
	group?: string;
	endGroup?: boolean;
}

function splitTopAddr(s: string): AddrItem[] {
	const items: AddrItem[] = [];
	let cur = "";
	let quote = false;
	let angle = false;
	let depth = 0;
	let inGroup = false;
	const flush = () => {
		if (cur.trim()) items.push({ text: cur.trim() });
		cur = "";
	};
	for (let i = 0; i < s.length; i++) {
		const c = s[i]!;
		if (quote) {
			cur += c;
			if (c === "\\" && i + 1 < s.length) cur += s[++i];
			else if (c === '"') quote = false;
			continue;
		}
		if (depth) {
			cur += c;
			if (c === "(") depth++;
			else if (c === ")") depth--;
			continue;
		}
		if (c === '"') {
			quote = true;
			cur += c;
		} else if (c === "(") {
			depth++;
			cur += c;
		} else if (c === "<") {
			angle = true;
			cur += c;
		} else if (c === ">") {
			angle = false;
			cur += c;
		} else if (c === ":" && !angle && !inGroup) {
			items.push({ group: unquote(cur) });
			cur = "";
			inGroup = true;
		} else if (c === ";" && inGroup) {
			flush();
			items.push({ endGroup: true });
			inGroup = false;
		} else if (c === "," && !angle) flush();
		else cur += c;
	}
	flush();
	return items;
}

function parseOne(text: string): Addr | null {
	const { text: t, comment } = stripComments(text);
	const lt = t.lastIndexOf("<");
	const gt = t.lastIndexOf(">");
	let addr: string;
	let name: string | null = null;
	if (lt !== -1 && gt > lt) {
		addr = t.slice(lt + 1, gt).trim();
		const n = unquote(t.slice(0, lt));
		name = n || null;
		const route = addr.match(/^@[^:]*:(.*)$/); // obsolete source route
		if (route) addr = route[1]!;
	} else {
		addr = unquote(t);
		name = comment?.trim() || null;
	}
	if (!addr) return null;
	const at = addr.lastIndexOf("@");
	if (at === -1) return { name, mailbox: addr, host: null };
	return { name, mailbox: addr.slice(0, at), host: addr.slice(at + 1) };
}

// ---------- RFC 2047 ----------

const decoderCache = new Map<string, TextDecoder | null>();
function decoderFor(cs: string): TextDecoder | null {
	cs = cs.toLowerCase();
	let d = decoderCache.get(cs);
	if (d === undefined) {
		try {
			d = new TextDecoder(cs);
		} catch {
			d = null;
		}
		decoderCache.set(cs, d);
	}
	return d;
}

/** Decode a binary-string header value into a real unicode string (RFC 2047 words + 8bit utf-8 guess). */
export function decodeWords(s: string): string {
	let src = s;
	if (/[\x80-\xff]/.test(src)) {
		// raw 8-bit header: usually UTF-8
		try {
			src = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(src, "latin1"));
		} catch {
			/* keep latin1 */
		}
	}
	return src
		.replace(/(\?=)\s+(=\?)/g, "$1$2")
		.replace(/=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, cs: string, enc: string, text: string) => {
			cs = cs.replace(/\*.*$/, "");
			try {
				let bytes: Buffer;
				if (enc.toLowerCase() === "b") bytes = Buffer.from(text, "base64");
				else {
					const t = text.replace(/_/g, " ").replace(/=([0-9a-fA-F]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16)));
					bytes = Buffer.from(t, "latin1");
				}
				return (decoderFor(cs) ?? new TextDecoder("utf-8")).decode(bytes);
			} catch {
				return text;
			}
		});
}

function addrsToText(list: Addr[]): string {
	return list
		.filter((a) => a.mailbox !== null)
		.map((a) => `${a.name ? decodeWords(a.name) : ""} <${a.mailbox}${a.host ? "@" + a.host : ""}>`)
		.join(", ");
}

// ---------- structure ----------

function envelopeFrom(h: Headers): Envelope {
	const from = parseAddressList(first(h, "from"));
	const sender = parseAddressList(first(h, "sender"));
	const replyTo = parseAddressList(first(h, "reply-to"));
	return {
		date: first(h, "date"),
		subject: first(h, "subject"),
		from,
		sender: sender.length ? sender : from,
		replyTo: replyTo.length ? replyTo : from,
		to: parseAddressList(first(h, "to")),
		cc: parseAddressList(first(h, "cc")),
		bcc: parseAddressList(first(h, "bcc")),
		inReplyTo: first(h, "in-reply-to"),
		messageId: first(h, "message-id"),
	};
}

function countLines(raw: Uint8Array, s: number, e: number): number {
	let n = 0;
	for (let i = s; i < e; i++) if (raw[i] === 0x0a) n++;
	return n;
}

function parsePart(raw: Uint8Array, start: number, end: number, parentIsDigest: boolean, depth: number): Part {
	const { hend, bstart } = findHeaderEnd(raw, start, end);
	const h = parseHeaders(bin(raw, start, hend));
	const ct = parseValueParams(first(h, "content-type"));
	let [type, subtype] = ct.value.toLowerCase().split("/");
	if (!type || !subtype || !/^[a-z0-9!#$&^_.+-]+$/.test(type) || !/^[a-z0-9!#$&^_.+-]+$/.test(subtype)) {
		type = parentIsDigest ? "message" : "text";
		subtype = parentIsDigest ? "rfc822" : "plain";
	}
	const dispo = parseValueParams(first(h, "content-disposition"));
	const part: Part = {
		hs: start,
		he: bstart,
		be: end,
		type: type.toUpperCase(),
		subtype: subtype.toUpperCase(),
		params: ct.params.length || first(h, "content-type") ? ct.params : type === "text" ? [["CHARSET", "us-ascii"]] : [],
		id: first(h, "content-id"),
		desc: first(h, "content-description"),
		enc: (first(h, "content-transfer-encoding") ?? "7bit").toUpperCase(),
		size: end - bstart,
		lines: 0,
		md5: first(h, "content-md5"),
		disposition: dispo.value ? { type: dispo.value.toUpperCase(), params: dispo.params } : null,
		language: first(h, "content-language"),
		location: first(h, "content-location"),
	};

	if (type === "multipart" && depth < 20) {
		const boundary = getParam(ct.params, "BOUNDARY");
		part.children = [];
		if (boundary) {
			const delim = Buffer.from("--" + boundary, "latin1");
			const marks: { s: number; e: number; last: boolean }[] = [];
			let i = bstart;
			while (i < end) {
				const idx = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).indexOf(delim, i);
				if (idx === -1 || idx >= end) break;
				const atLineStart = idx === bstart || raw[idx - 1] === 0x0a;
				const after = idx + delim.length;
				if (atLineStart) {
					const last = raw[after] === 0x2d && raw[after + 1] === 0x2d;
					// end of delimiter line
					const nl = raw.indexOf(0x0a, after);
					const lineEnd = nl === -1 || nl >= end ? end : nl + 1;
					marks.push({ s: idx, e: lineEnd, last });
					if (last) break;
					i = lineEnd;
				} else i = after;
			}
			for (let k = 0; k < marks.length; k++) {
				const m = marks[k]!;
				if (m.last) break;
				const cs = m.e;
				let ce = marks[k + 1] ? marks[k + 1]!.s : end;
				// strip the CRLF/LF that belongs to the delimiter
				if (ce > cs && raw[ce - 1] === 0x0a) ce--;
				if (ce > cs && raw[ce - 1] === 0x0d) ce--;
				part.children.push(parsePart(raw, cs, Math.max(cs, ce), subtype === "digest", depth + 1));
			}
		}
		if (part.children.length === 0) {
			// degenerate: present as empty text part so clients don't choke
			part.children.push({
				hs: bstart,
				he: bstart,
				be: end,
				type: "TEXT",
				subtype: "PLAIN",
				params: [["CHARSET", "us-ascii"]],
				id: null,
				desc: null,
				enc: "7BIT",
				size: end - bstart,
				lines: 0,
				md5: null,
				disposition: null,
				language: null,
				location: null,
			});
		}
		part.size = 0;
	} else if (type === "message" && subtype === "rfc822" && depth < 20) {
		const child = parsePart(raw, bstart, end, false, depth + 1);
		const { hend: ch, bstart: cb } = findHeaderEnd(raw, bstart, end);
		part.children = [child];
		part.envelope = envelopeFrom(parseHeaders(bin(raw, bstart, ch)));
		void cb;
		part.lines = countLines(raw, bstart, end);
	} else if (type === "text") {
		part.lines = countLines(raw, bstart, end);
	}
	return part;
}

function parseDate(s: string | null): number {
	if (!s) return 0;
	const t = Date.parse(s.replace(/\s*\(.*\)\s*$/, ""));
	return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
}

export function parseMessage(raw: Uint8Array): Parsed {
	const root = parsePart(raw, 0, raw.byteLength, false, 0);
	const { hend } = findHeaderEnd(raw, 0, raw.byteLength);
	const h = parseHeaders(bin(raw, 0, hend));
	const envelope = envelopeFrom(h);
	return {
		root,
		envelope,
		search: {
			from: addrsToText(envelope.from),
			to: addrsToText(envelope.to),
			cc: addrsToText(envelope.cc),
			bcc: addrsToText(envelope.bcc),
			subject: decodeWords(envelope.subject ?? ""),
			sentDate: parseDate(envelope.date),
			messageId: envelope.messageId ?? "",
		},
	};
}

// ---------- IMAP serialisation ----------

export const NIL = "NIL";

export function imapStr(s: string | null | undefined): string {
	if (s === null || s === undefined) return NIL;
	// quoted-string only for printable ASCII without specials
	if (/^[\x20-\x7e]*$/.test(s) && !/["\\]/.test(s) && s.length < 1000) return `"${s}"`;
	return `{${s.length}}\r\n${s}`;
}

const addrList = (l: Addr[]) =>
	l.length ? `(${l.map((a) => `(${imapStr(a.name)} NIL ${imapStr(a.mailbox)} ${imapStr(a.host)})`).join("")})` : NIL;

export function formatEnvelope(e: Envelope): string {
	return `(${imapStr(e.date)} ${imapStr(e.subject)} ${addrList(e.from)} ${addrList(e.sender)} ${addrList(e.replyTo)} ${addrList(e.to)} ${addrList(e.cc)} ${addrList(e.bcc)} ${imapStr(e.inReplyTo)} ${imapStr(e.messageId)})`;
}

const paramList = (p: [string, string][]) => (p.length ? `(${p.map(([k, v]) => `${imapStr(k)} ${imapStr(v)}`).join(" ")})` : NIL);

export function formatBodyStructure(p: Part, extended: boolean): string {
	if (p.children && p.type === "MULTIPART") {
		let s = `(${p.children.map((c) => formatBodyStructure(c, extended)).join("")} ${imapStr(p.subtype)}`;
		if (extended) {
			s += ` ${paramList(p.params)} ${p.disposition ? `(${imapStr(p.disposition.type)} ${paramList(p.disposition.params)})` : NIL} ${imapStr(p.language)} ${imapStr(p.location)}`;
		}
		return s + ")";
	}
	let s = `(${imapStr(p.type)} ${imapStr(p.subtype)} ${paramList(p.params)} ${imapStr(p.id)} ${imapStr(p.desc)} ${imapStr(p.enc)} ${p.size}`;
	if (p.type === "MESSAGE" && p.subtype === "RFC822" && p.envelope && p.children?.[0]) {
		s += ` ${formatEnvelope(p.envelope)} ${formatBodyStructure(p.children[0], extended)} ${p.lines}`;
	} else if (p.type === "TEXT") s += ` ${p.lines}`;
	if (extended) {
		s += ` ${imapStr(p.md5)} ${p.disposition ? `(${imapStr(p.disposition.type)} ${paramList(p.disposition.params)})` : NIL} ${imapStr(p.language)} ${imapStr(p.location)}`;
	}
	return s + ")";
}

// ---------- section extraction ----------

export interface SectionSpec {
	path: number[];
	sub: "" | "HEADER" | "TEXT" | "MIME" | "HEADER.FIELDS" | "HEADER.FIELDS.NOT";
	fields: string[];
}

export function parseSectionSpec(s: string): SectionSpec | null {
	const m = s.match(/^((?:\d+\.)*\d+)?\.?(HEADER\.FIELDS\.NOT|HEADER\.FIELDS|HEADER|TEXT|MIME)?(?:\s*\(([^)]*)\))?$/i);
	if (!m) return null;
	if (!m[1] && !m[2] && s !== "") return null;
	const path = m[1] ? m[1].split(".").map(Number) : [];
	const sub = (m[2]?.toUpperCase() ?? "") as SectionSpec["sub"];
	const fields = m[3] ? m[3].split(/\s+/).filter(Boolean).map((f) => f.replace(/^"|"$/g, "").toLowerCase()) : [];
	return { path, sub, fields };
}

export function getSection(raw: Uint8Array, root: Part, spec: SectionSpec): Uint8Array | null {
	let cur: Part = root;
	for (const n of spec.path) {
		if (cur.type === "MESSAGE" && cur.subtype === "RFC822" && cur.children?.[0]) cur = cur.children[0];
		if (cur.type === "MULTIPART") {
			const c = cur.children?.[n - 1];
			if (!c) return null;
			cur = c;
		} else if (n !== 1) return null;
	}
	// HEADER/TEXT on a message/rfc822 part address the embedded message
	let target = cur;
	if (spec.sub !== "" && spec.sub !== "MIME" && spec.path.length > 0 && cur.type === "MESSAGE" && cur.subtype === "RFC822" && cur.children?.[0]) {
		target = cur.children[0];
	}
	switch (spec.sub) {
		case "":
			if (spec.path.length === 0) return raw;
			return raw.subarray(cur.he, cur.be);
		case "HEADER":
			return raw.subarray(target.hs, target.he);
		case "MIME":
			if (spec.path.length === 0) return null;
			return raw.subarray(cur.hs, cur.he);
		case "TEXT":
			return raw.subarray(target.he, target.be);
		case "HEADER.FIELDS":
		case "HEADER.FIELDS.NOT": {
			const text = bin(raw, target.hs, target.he).replace(/\r?\n$/, "");
			const lines = text.replace(/\r?\n(?=[ \t])/g, "\x00").split(/\r?\n/);
			const want = new Set(spec.fields);
			const out: string[] = [];
			for (const l of lines) {
				if (!l) continue;
				const name = l.slice(0, l.indexOf(":")).trim().toLowerCase();
				const hit = want.has(name);
				if (hit === (spec.sub === "HEADER.FIELDS")) out.push(l.replace(/\x00/g, "\r\n"));
			}
			return Buffer.from(out.join("\r\n") + (out.length ? "\r\n" : "") + "\r\n", "latin1");
		}
	}
}

// ---------- text extraction for SEARCH BODY/TEXT ----------

export function bodyText(raw: Uint8Array, root: Part): string {
	const chunks: string[] = [];
	const walk = (p: Part) => {
		if (p.children) {
			p.children.forEach(walk);
			return;
		}
		if (p.type !== "TEXT") return;
		let bytes: Buffer = Buffer.from(raw.buffer, raw.byteOffset + p.he, p.be - p.he);
		if (p.enc === "BASE64") bytes = Buffer.from(bytes.toString("latin1"), "base64");
		else if (p.enc === "QUOTED-PRINTABLE") {
			const t = bytes.toString("latin1").replace(/=\r?\n/g, "").replace(/=([0-9a-fA-F]{2})/g, (_m, x: string) => String.fromCharCode(parseInt(x, 16)));
			bytes = Buffer.from(t, "latin1");
		}
		const cs = getParam(p.params, "CHARSET") ?? "utf-8";
		chunks.push((decoderFor(cs) ?? new TextDecoder("utf-8")).decode(bytes));
	};
	walk(root);
	return chunks.join("\n");
}

export function headerText(raw: Uint8Array, root: Part): string {
	return decodeWords(bin(raw, root.hs, root.he));
}
