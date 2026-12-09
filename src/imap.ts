import type { Duplex } from "node:stream";
import { Auth, type Config } from "./config.ts";
import { Conn, type Chunk } from "./net.ts";
import {
	formatBodyStructure,
	formatEnvelope,
	getSection,
	imapStr,
	parseSectionSpec,
	type SectionSpec,
} from "./mime.ts";
import {
	F_SEEN,
	SYSTEM_FLAGS,
	rowEnvelope,
	rowStructure,
	type MailboxRow,
	type MessageRow,
	type Store,
} from "./store.ts";
import {
	ImapError,
	formatInternalDate,
	mutf7Decode,
	mutf7Encode,
	parseInternalDate,
	seqSet,
	text,
	tokenize,
	utf8,
	type Tok,
} from "./imap-parse.ts";
import { compileSearch } from "./search.ts";

const CAPS = "IMAP4rev1 LITERAL+ SASL-IR UIDPLUS MOVE IDLE NAMESPACE CHILDREN UNSELECT ENABLE SPECIAL-USE LIST-EXTENDED ID STATUS=SIZE AUTH=PLAIN";

interface Selected {
	mb: MailboxRow;
	ro: boolean;
	uids: number[];
	modseq: number;
	version: number;
}

interface FetchItem {
	label: string;
	kind: "FLAGS" | "UID" | "INTERNALDATE" | "SIZE" | "ENVELOPE" | "BODYSTRUCTURE" | "BODY" | "SECTION" | "RFC822" | "RFC822.HEADER" | "RFC822.TEXT";
	peek: boolean;
	spec?: SectionSpec;
	partial?: { off: number; len: number };
}

export function handleImap(socket: Duplex, ip: string, cfg: Config, auth: Auth, store: Store): void {
	const c = new Conn(socket, ip, 45 * 60_000, cfg.preAuthSeconds * 1000);
	const s = new Session(c, cfg, auth, store);
	void s.run().catch((e) => {
		console.error("[imap] session error", e);
		c.destroy();
	});
}

function flagString(row: MessageRow): string {
	const f = SYSTEM_FLAGS.filter(([, bit]) => row.flags & bit).map(([n]) => n);
	const kw = row.keywords ? row.keywords.split(" ") : [];
	return `(${[...f, ...kw].join(" ")})`;
}

function parseFlags(t: Tok | undefined): { bits: number; keywords: string[] } {
	if (!t || t.k !== "list") throw new ImapError("BAD", "flags list expected");
	let bits = 0;
	const keywords: string[] = [];
	for (const f of t.v) {
		const name = text(f);
		const sys = SYSTEM_FLAGS.find(([n]) => n.toLowerCase() === name.toLowerCase());
		if (sys) bits |= sys[1];
		else if (!name.startsWith("\\") && /^[\x21-\x7e]+$/.test(name)) keywords.push(name);
	}
	return { bits, keywords };
}

function parseFetchItems(t: Tok | undefined): FetchItem[] {
	if (!t) throw new ImapError("BAD", "missing fetch items");
	const names: string[] = t.k === "list" ? t.v.map(text) : [text(t)];
	const expanded: string[] = [];
	for (const n of names) {
		const u = n.toUpperCase();
		if (u === "ALL") expanded.push("FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE");
		else if (u === "FAST") expanded.push("FLAGS", "INTERNALDATE", "RFC822.SIZE");
		else if (u === "FULL") expanded.push("FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE", "BODY");
		else expanded.push(n);
	}
	return expanded.map((n): FetchItem => {
		const u = n.toUpperCase();
		switch (u) {
			case "FLAGS":
				return { label: "FLAGS", kind: "FLAGS", peek: true };
			case "UID":
				return { label: "UID", kind: "UID", peek: true };
			case "INTERNALDATE":
				return { label: "INTERNALDATE", kind: "INTERNALDATE", peek: true };
			case "RFC822.SIZE":
				return { label: "RFC822.SIZE", kind: "SIZE", peek: true };
			case "ENVELOPE":
				return { label: "ENVELOPE", kind: "ENVELOPE", peek: true };
			case "BODYSTRUCTURE":
				return { label: "BODYSTRUCTURE", kind: "BODYSTRUCTURE", peek: true };
			case "BODY":
				return { label: "BODY", kind: "BODY", peek: true };
			case "RFC822":
				return { label: "RFC822", kind: "RFC822", peek: false };
			case "RFC822.HEADER":
				return { label: "RFC822.HEADER", kind: "RFC822.HEADER", peek: true };
			case "RFC822.TEXT":
				return { label: "RFC822.TEXT", kind: "RFC822.TEXT", peek: false };
		}
		const m = n.match(/^BODY(\.PEEK)?\[(.*)\](?:<(\d+)\.(\d+)>)?$/is);
		if (!m) throw new ImapError("BAD", `unknown fetch item ${n}`);
		const spec = parseSectionSpec(m[2]!);
		if (!spec) throw new ImapError("BAD", "invalid section");
		const partial = m[3] !== undefined ? { off: Number(m[3]), len: Number(m[4]) } : undefined;
		return {
			label: `BODY[${m[2]!.toUpperCase()}]${partial ? `<${partial.off}>` : ""}`,
			kind: "SECTION",
			peek: !!m[1],
			spec,
			partial,
		};
	});
}

class Session {
	private out: Chunk[] = [];
	private authed = false;
	private sel: Selected | null = null;

	constructor(
		private c: Conn,
		private cfg: Config,
		private auth: Auth,
		private store: Store,
	) {}

	private emit(...chunks: Chunk[]): void {
		this.out.push(...chunks);
	}

	private async flush(): Promise<void> {
		if (this.out.length === 0) return;
		const o = this.out;
		this.out = [];
		await this.c.write(...o);
	}

	// ---------- reading commands ----------

	private async readCommand(): Promise<{ tag: string; toks: Tok[] } | null> {
		let line = "";
		const lits: string[] = [];
		for (;;) {
			const l = await this.c.readLine(this.authed ? 1 << 20 : 8192);
			if (l === null) return null;
			const s = l.toString("latin1").replace(/\x01/g, "");
			const m = s.match(/\{(\d+)(\+?)\}$/);
			if (!m) {
				line += s;
				break;
			}
			const n = Number(m[1]);
			if (n > (this.authed ? this.cfg.maxMessageBytes : 4096)) {
				await this.c.write("* BYE literal too large\r\n");
				this.c.destroy();
				return null;
			}
			line += `${s.slice(0, m.index)}\x01${lits.length}\x01`;
			if (!m[2]) await this.c.write("+ Ready for literal data\r\n");
			const data = await this.c.readBytes(n);
			if (data === null) return null;
			lits.push(data.toString("latin1"));
		}
		const sp = line.indexOf(" ");
		const tag = sp === -1 ? line : line.slice(0, sp);
		let toks: Tok[] = [];
		let parseError: ImapError | null = null;
		try {
			toks = tokenize(sp === -1 ? "" : line.slice(sp + 1), lits);
		} catch (e) {
			if (e instanceof ImapError) parseError = e;
			else throw e;
		}
		if (parseError) {
			await this.c.write(`${tag || "*"} BAD ${parseError.message}\r\n`);
			return this.readCommand();
		}
		return { tag: tag || "*", toks };
	}

	async run(): Promise<void> {
		await this.c.write(`* OK [CAPABILITY ${CAPS}] mailbridge ready\r\n`);
		for (;;) {
			const cmd = await this.readCommand();
			if (!cmd) return;
			const { tag, toks } = cmd;
			let resp = "OK";
			let info = "completed";
			let code = "";
			try {
				const name = toks[0]?.k === "atom" ? toks[0].v.toUpperCase() : "";
				if (!name) throw new ImapError("BAD", "missing command");
				const r = await this.dispatch(name, toks.slice(1));
				if (r === "close") {
					await this.flush();
					this.c.end();
					return;
				}
				if (r) ({ code = "", info = "completed" } = r);
				info = `${name} ${info}`;
			} catch (e) {
				if (e instanceof ImapError) {
					resp = e.kind;
					info = e.message;
					code = e.code ?? "";
				} else {
					console.error("[imap] command failed", e);
					resp = "NO";
					info = "internal error";
					code = "SERVERBUG";
				}
			}
			await this.flush();
			await this.c.write(`${tag} ${resp} ${code ? `[${code}] ` : ""}${info}\r\n`);
		}
	}

	// ---------- dispatch ----------

	private requireAuth(): void {
		if (!this.authed) throw new ImapError("BAD", "authenticate first");
	}

	private requireSel(): Selected {
		this.requireAuth();
		if (!this.sel) throw new ImapError("BAD", "no mailbox selected");
		return this.sel;
	}

	private async dispatch(name: string, a: Tok[]): Promise<{ code?: string; info?: string } | "close" | void> {
		switch (name) {
			case "CAPABILITY":
				this.emit(`* CAPABILITY ${CAPS}\r\n`);
				return;
			case "NOOP":
			case "CHECK":
				await this.sync(true);
				return;
			case "LOGOUT":
				this.emit("* BYE logging out\r\n");
				this.sel = null;
				return "close";
			case "ID":
				this.emit('* ID ("name" "mailbridge")\r\n');
				return;
			case "STARTTLS":
				throw new ImapError("NO", "TLS already active");
			case "LOGIN": {
				const ok = await this.auth.login(this.c, utf8(text(a[0])), utf8(text(a[1])));
				if (!ok) throw new ImapError("NO", "invalid credentials", "AUTHENTICATIONFAILED");
				this.authed = true;
				return { code: `CAPABILITY ${CAPS}`, info: "logged in" };
			}
			case "AUTHENTICATE": {
				if (text(a[0]).toUpperCase() !== "PLAIN") throw new ImapError("NO", "unsupported mechanism");
				let b64 = a[1] ? text(a[1]) : null;
				if (b64 === null) {
					await this.c.write("+ \r\n");
					const l = await this.c.readLine(8192);
					if (l === null) return "close";
					b64 = l.toString("latin1");
				}
				if (b64 === "*") throw new ImapError("BAD", "cancelled");
				const [, user = "", pass = ""] = Buffer.from(b64, "base64").toString("utf8").split("\0");
				if (!(await this.auth.login(this.c, user, pass))) throw new ImapError("NO", "invalid credentials", "AUTHENTICATIONFAILED");
				this.authed = true;
				return { code: `CAPABILITY ${CAPS}`, info: "logged in" };
			}
		}
		this.requireAuth();
		switch (name) {
			case "NAMESPACE":
				this.emit('* NAMESPACE (("" "/")) NIL NIL\r\n');
				return;
			case "ENABLE":
				this.emit("* ENABLED\r\n");
				return;
			case "LIST":
				this.list(a, false);
				return;
			case "LSUB":
				this.list(a, true);
				return;
			case "STATUS":
				this.status(a);
				return;
			case "SELECT":
			case "EXAMINE":
				return this.select(a, name === "EXAMINE");
			case "CREATE":
				return this.create(a);
			case "DELETE":
				return this.deleteMailbox(a);
			case "RENAME":
				return this.rename(a);
			case "SUBSCRIBE":
			case "UNSUBSCRIBE": {
				const mb = this.store.mailbox(this.mbName(a[0]));
				if (!mb) throw new ImapError("NO", "no such mailbox");
				this.store.setSubscribed(mb.id, name === "SUBSCRIBE");
				return;
			}
			case "APPEND":
				return this.append(a);
			case "IDLE":
				return this.idle();
			case "CLOSE": {
				const sel = this.requireSel();
				if (!sel.ro) this.store.expunge(sel.mb.id, this.store.deletedUids(sel.mb.id));
				this.sel = null;
				return;
			}
			case "UNSELECT":
				this.requireSel();
				this.sel = null;
				return;
			case "EXPUNGE":
				this.expunge(false, null);
				await this.sync(true);
				return;
			case "SEARCH":
			case "FETCH":
			case "STORE":
			case "COPY":
			case "MOVE":
				return this.selectedCmd(name, false, a);
			case "UID": {
				const sub = text(a[0]).toUpperCase();
				if (sub === "EXPUNGE") {
					this.expunge(true, text(a[1]));
					await this.sync(true);
					return;
				}
				if (!["SEARCH", "FETCH", "STORE", "COPY", "MOVE"].includes(sub)) throw new ImapError("BAD", "unknown UID command");
				return this.selectedCmd(sub, true, a.slice(1));
			}
		}
		throw new ImapError("BAD", `unknown command ${name}`);
	}

	private async selectedCmd(name: string, uid: boolean, a: Tok[]): Promise<{ code?: string } | void> {
		const sel = this.requireSel();
		let res: { code?: string } | undefined;
		switch (name) {
			case "SEARCH":
				this.search(sel, uid, a);
				break;
			case "FETCH":
				this.fetch(sel, uid, a);
				break;
			case "STORE":
				this.storeFlags(sel, uid, a);
				break;
			case "COPY":
				res = this.copy(sel, uid, a, false);
				break;
			case "MOVE":
				res = this.copy(sel, uid, a, true);
				break;
		}
		// expunges must not be reported during FETCH/STORE/SEARCH
		await this.sync(name === "COPY" || name === "MOVE");
		return res;
	}

	// ---------- mailbox commands ----------

	private mbName(t: Tok | undefined): string {
		const n = mutf7Decode(utf8(text(t)));
		return n.toUpperCase() === "INBOX" ? "INBOX" : n;
	}

	private list(a: Tok[], lsubOnly: boolean): void {
		let subscribedOnly = lsubOnly;
		let specialOnly = false;
		let i = 0;
		if (a[0]?.k === "list") {
			for (const o of a[0].v) {
				const u = text(o).toUpperCase();
				if (u === "SUBSCRIBED") subscribedOnly = true;
				if (u === "SPECIAL-USE") specialOnly = true;
			}
			i = 1;
		}
		const ref = this.mbName(a[i]);
		const patTok = a[i + 1];
		const patterns = patTok?.k === "list" ? patTok.v.map((p) => mutf7Decode(utf8(text(p)))) : [mutf7Decode(utf8(text(patTok)))];
		const cmd = lsubOnly ? "LSUB" : "LIST";
		for (const pat of patterns) {
			if (pat === "") {
				this.emit(`* ${cmd} (\\Noselect) "/" ""\r\n`);
				continue;
			}
			const full = ref && ref !== "INBOX" ? ref + pat : pat;
			const re = new RegExp(
				"^" +
					full
						.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
						.replace(/\*/g, ".*")
						.replace(/%/g, "[^/]*") +
					"$",
				"i",
			);
			const all = this.store.mailboxes();
			for (const mb of all) {
				if (!re.test(mb.name)) continue;
				if (subscribedOnly && !mb.subscribed) continue;
				if (specialOnly && !mb.special) continue;
				const hasChildren = all.some((o) => o.name.startsWith(mb.name + "/"));
				const attrs = [hasChildren ? "\\HasChildren" : "\\HasNoChildren", ...(mb.special ? [mb.special] : [])];
				this.emit(`* ${cmd} (${attrs.join(" ")}) "/" ${imapStr(mutf7Encode(mb.name))}\r\n`);
			}
		}
	}

	private status(a: Tok[]): void {
		const mb = this.store.mailbox(this.mbName(a[0]));
		if (!mb) throw new ImapError("NO", "no such mailbox", "NONEXISTENT");
		const items = a[1];
		if (!items || items.k !== "list") throw new ImapError("BAD", "status items expected");
		const cnt = this.store.counts(mb.id);
		const vals = items.v.map((t) => {
			const k = text(t).toUpperCase();
			switch (k) {
				case "MESSAGES":
					return `${k} ${cnt.messages}`;
				case "RECENT":
					return `${k} 0`;
				case "UIDNEXT":
					return `${k} ${mb.uidnext}`;
				case "UIDVALIDITY":
					return `${k} ${mb.uidvalidity}`;
				case "UNSEEN":
					return `${k} ${cnt.unseen}`;
				case "SIZE":
					return `${k} ${cnt.size}`;
				default:
					throw new ImapError("BAD", `unknown status item ${k}`);
			}
		});
		this.emit(`* STATUS ${imapStr(mutf7Encode(mb.name))} (${vals.join(" ")})\r\n`);
	}

	private select(a: Tok[], ro: boolean): { code: string; info: string } {
		this.sel = null;
		const mb = this.store.mailbox(this.mbName(a[0]));
		if (!mb) throw new ImapError("NO", "no such mailbox", "NONEXISTENT");
		const uids = this.store.uids(mb.id);
		const kw = new Set<string>();
		for (const r of this.store.db.query<{ keywords: string }, [number]>("SELECT DISTINCT keywords FROM message WHERE mailbox_id = ? AND keywords != ''").all(mb.id)) {
			for (const k of r.keywords.split(" ")) kw.add(k);
		}
		const flags = [...SYSTEM_FLAGS.map(([n]) => n), ...kw].join(" ");
		this.sel = { mb, ro, uids, modseq: this.store.highestModseq(), version: this.store.version(mb.id) };
		this.emit(`* FLAGS (${flags})\r\n`, `* OK [PERMANENTFLAGS (${flags} \\*)] Flags permitted\r\n`, `* ${uids.length} EXISTS\r\n`, "* 0 RECENT\r\n");
		const unseenRow = this.store.db.query<{ uid: number }, [number]>("SELECT MIN(uid) uid FROM message WHERE mailbox_id = ? AND (flags & 1) = 0").get(mb.id);
		if (unseenRow?.uid) this.emit(`* OK [UNSEEN ${uids.indexOf(unseenRow.uid) + 1}] First unseen\r\n`);
		this.emit(`* OK [UIDVALIDITY ${mb.uidvalidity}] UIDs valid\r\n`, `* OK [UIDNEXT ${mb.uidnext}] Predicted next UID\r\n`);
		return { code: ro ? "READ-ONLY" : "READ-WRITE", info: "completed" };
	}

	private create(a: Tok[]): void {
		const name = this.mbName(a[0]).replace(/\/+$/, "");
		if (!name || name === "INBOX" || this.store.mailbox(name)) throw new ImapError("NO", "mailbox exists", "ALREADYEXISTS");
		const parts = name.split("/");
		for (let i = 1; i <= parts.length; i++) {
			const p = parts.slice(0, i).join("/");
			if (!this.store.mailbox(p)) this.store.createMailbox(p);
		}
	}

	private deleteMailbox(a: Tok[]): void {
		const mb = this.store.mailbox(this.mbName(a[0]));
		if (!mb) throw new ImapError("NO", "no such mailbox", "NONEXISTENT");
		if (mb.name === "INBOX" || mb.special) throw new ImapError("NO", "cannot delete special mailbox");
		if (this.sel?.mb.id === mb.id) this.sel = null;
		this.store.deleteMailbox(mb.id);
	}

	private rename(a: Tok[]): void {
		const from = this.store.mailbox(this.mbName(a[0]));
		const to = this.mbName(a[1]);
		if (!from) throw new ImapError("NO", "no such mailbox", "NONEXISTENT");
		if (this.store.mailbox(to)) throw new ImapError("NO", "target exists", "ALREADYEXISTS");
		if (from.name === "INBOX" || from.special) throw new ImapError("NO", "cannot rename special mailbox");
		for (const mb of this.store.mailboxes()) {
			if (mb.id === from.id) this.store.renameMailbox(mb.id, to);
			else if (mb.name.startsWith(from.name + "/")) this.store.renameMailbox(mb.id, to + mb.name.slice(from.name.length));
		}
	}

	private append(a: Tok[]): { code: string; info: string } {
		const mb = this.store.mailbox(this.mbName(a[0]));
		const msg = a[a.length - 1];
		if (!mb) throw new ImapError("NO", "no such mailbox", "TRYCREATE");
		if (!msg || msg.k !== "str") throw new ImapError("BAD", "message literal expected");
		const flagTok = a.slice(1, -1).find((t) => t.k === "list");
		const dateTok = a.slice(1, -1).find((t) => t.k === "str");
		const { bits, keywords } = flagTok ? parseFlags(flagTok) : { bits: 0, keywords: [] };
		const internaldate = (dateTok && parseInternalDate(text(dateTok))) || undefined;
		const { uid } = this.store.add(mb.id, { raw: Buffer.from(msg.v, "latin1"), flags: bits, keywords: keywords.join(" "), internaldate });
		void this.sync(true);
		return { code: `APPENDUID ${mb.uidvalidity} ${uid}`, info: "completed" };
	}

	private async idle(): Promise<void> {
		await this.c.write("+ idling\r\n");
		const onChange = (id: number) => {
			if (this.sel && this.sel.mb.id === id) void this.sync(true).then(() => this.flush());
		};
		this.store.on("change", onChange);
		try {
			for (;;) {
				const l = await this.c.readLine(1024);
				if (l === null) return;
				if (l.toString("latin1").trim().toUpperCase() === "DONE") break;
			}
		} finally {
			this.store.off("change", onChange);
		}
	}

	// ---------- selected-state sync ----------

	private async sync(allowExpunge: boolean): Promise<void> {
		const sel = this.sel;
		if (!sel) return;
		const v = this.store.version(sel.mb.id);
		if (v === sel.version) return;
		const dbUids = this.store.uids(sel.mb.id);
		if (allowExpunge) {
			const alive = new Set(dbUids);
			for (let i = 0; i < sel.uids.length; ) {
				if (alive.has(sel.uids[i]!)) i++;
				else {
					sel.uids.splice(i, 1);
					this.emit(`* ${i + 1} EXPUNGE\r\n`);
				}
			}
		}
		const last = sel.uids[sel.uids.length - 1] ?? 0;
		const added = dbUids.filter((u) => u > last);
		const changed = this.store.changedSince(sel.mb.id, sel.modseq);
		sel.uids.push(...added);
		if (added.length) this.emit(`* ${sel.uids.length} EXISTS\r\n`, "* 0 RECENT\r\n");
		const newSet = new Set(added);
		for (const row of changed) {
			const idx = sel.uids.indexOf(row.uid);
			if (idx !== -1 && !newSet.has(row.uid)) this.emit(`* ${idx + 1} FETCH (UID ${row.uid} FLAGS ${flagString(row)})\r\n`);
		}
		sel.modseq = this.store.highestModseq();
		sel.version = v;
		await this.flush();
	}

	private resolve(sel: Selected, set: string, uid: boolean): { seq: number; uid: number }[] {
		const max = uid ? (sel.uids[sel.uids.length - 1] ?? 0) : sel.uids.length;
		const inSet = seqSet(set, max);
		const out: { seq: number; uid: number }[] = [];
		sel.uids.forEach((u, i) => {
			if (inSet(uid ? u : i + 1)) out.push({ seq: i + 1, uid: u });
		});
		return out;
	}

	// ---------- message commands ----------

	private search(sel: Selected, uid: boolean, a: Tok[]): void {
		const pred = compileSearch(a, sel.uids.length, sel.uids[sel.uids.length - 1] ?? 0);
		const hits: number[] = [];
		sel.uids.forEach((u, i) => {
			const row = this.store.message(sel.mb.id, u);
			if (!row) return;
			let raw: Buffer | null = null;
			const loadRaw = () => (raw ??= this.store.readBlob(row.blob));
			if (pred({ row, seq: i + 1, raw: loadRaw })) hits.push(uid ? u : i + 1);
		});
		this.emit(`* SEARCH${hits.map((h) => " " + h).join("")}\r\n`);
	}

	private fetch(sel: Selected, uid: boolean, a: Tok[]): void {
		const set = text(a[0]);
		const items = parseFetchItems(a[1]);
		if (uid && !items.some((i) => i.kind === "UID")) items.unshift({ label: "UID", kind: "UID", peek: true });
		const marksSeen = !sel.ro && items.some((i) => !i.peek);
		for (const { seq, uid: u } of this.resolve(sel, set, uid)) {
			let row = this.store.message(sel.mb.id, u);
			if (!row) continue;
			let seenChanged = false;
			if (marksSeen && !(row.flags & F_SEEN)) {
				this.store.setFlags(row, row.flags | F_SEEN, row.keywords);
				row = this.store.message(sel.mb.id, u)!;
				seenChanged = true;
			}
			const itemsNow = seenChanged && !items.some((i) => i.kind === "FLAGS") ? [...items, { label: "FLAGS", kind: "FLAGS" as const, peek: true }] : items;
			this.emit(...this.fetchRow(row, seq, itemsNow));
		}
	}

	private fetchRow(row: MessageRow, seq: number, items: FetchItem[]): Chunk[] {
		const out: Chunk[] = [`* ${seq} FETCH (`];
		let raw: Buffer | null = null;
		const getRaw = () => (raw ??= this.store.readBlob(row.blob));
		let first = true;
		const lit = (label: string, data: Uint8Array) => {
			out.push(`${label} {${data.byteLength}}\r\n`, data);
		};
		for (const it of items) {
			if (!first) out.push(" ");
			first = false;
			switch (it.kind) {
				case "FLAGS":
					out.push(`FLAGS ${flagString(row)}`);
					break;
				case "UID":
					out.push(`UID ${row.uid}`);
					break;
				case "INTERNALDATE":
					out.push(`INTERNALDATE "${formatInternalDate(row.internaldate)}"`);
					break;
				case "SIZE":
					out.push(`RFC822.SIZE ${row.size}`);
					break;
				case "ENVELOPE":
					out.push(`ENVELOPE ${formatEnvelope(rowEnvelope(row))}`);
					break;
				case "BODYSTRUCTURE":
					out.push(`BODYSTRUCTURE ${formatBodyStructure(rowStructure(row), true)}`);
					break;
				case "BODY":
					out.push(`BODY ${formatBodyStructure(rowStructure(row), false)}`);
					break;
				case "RFC822":
					lit("RFC822", getRaw());
					break;
				case "RFC822.HEADER": {
					const root = rowStructure(row);
					lit("RFC822.HEADER", getRaw().subarray(root.hs, root.he));
					break;
				}
				case "RFC822.TEXT": {
					const root = rowStructure(row);
					lit("RFC822.TEXT", getRaw().subarray(root.he, root.be));
					break;
				}
				case "SECTION": {
					let data = getSection(getRaw(), rowStructure(row), it.spec!) ?? Buffer.alloc(0);
					if (it.partial) data = data.subarray(it.partial.off, it.partial.off + it.partial.len);
					lit(it.label, data);
					break;
				}
			}
		}
		out.push(")\r\n");
		return out;
	}

	private storeFlags(sel: Selected, uid: boolean, a: Tok[]): void {
		if (sel.ro) throw new ImapError("NO", "mailbox is read-only", "READ-ONLY");
		const set = text(a[0]);
		const m = text(a[1]).toUpperCase().match(/^([+-]?)FLAGS(\.SILENT)?$/);
		if (!m) throw new ImapError("BAD", "invalid STORE item");
		const mode = m[1]!;
		const silent = !!m[2];
		const arg = a[2];
		const { bits, keywords } = parseFlags(arg?.k === "list" ? arg : { k: "list", v: arg ? [arg] : [] });
		for (const { seq, uid: u } of this.resolve(sel, set, uid)) {
			const row = this.store.message(sel.mb.id, u);
			if (!row) continue;
			const cur = row.keywords ? row.keywords.split(" ") : [];
			let nb: number;
			let nk: string[];
			if (mode === "+") {
				nb = row.flags | bits;
				nk = [...new Set([...cur, ...keywords])];
			} else if (mode === "-") {
				nb = row.flags & ~bits;
				nk = cur.filter((k) => !keywords.some((x) => x.toLowerCase() === k.toLowerCase()));
			} else {
				nb = bits;
				nk = keywords;
			}
			this.store.setFlags(row, nb, nk.join(" "));
			if (!silent) {
				const fresh = this.store.message(sel.mb.id, u)!;
				this.emit(`* ${seq} FETCH (${uid ? `UID ${u} ` : ""}FLAGS ${flagString(fresh)})\r\n`);
			}
		}
	}

	private copy(sel: Selected, uid: boolean, a: Tok[], move: boolean): { code: string } {
		const target = this.store.mailbox(this.mbName(a[1]));
		if (!target) throw new ImapError("NO", "no such mailbox", "TRYCREATE");
		if (move && sel.ro) throw new ImapError("NO", "mailbox is read-only", "READ-ONLY");
		const src: number[] = [];
		const dst: number[] = [];
		for (const { uid: u } of this.resolve(sel, text(a[0]), uid)) {
			const row = this.store.message(sel.mb.id, u);
			if (!row) continue;
			src.push(u);
			dst.push(this.store.copy(row, target.id));
		}
		if (move) {
			this.emit(`* OK [COPYUID ${target.uidvalidity} ${src.join(",")} ${dst.join(",")}] moved\r\n`);
			this.store.expunge(sel.mb.id, src);
		}
		return { code: src.length && !move ? `COPYUID ${target.uidvalidity} ${src.join(",")} ${dst.join(",")}` : "" };
	}

	/** EXPUNGE / UID EXPUNGE: remove \Deleted messages and report them. */
	private expunge(byUid: boolean, set: string | null): void {
		const sel = this.requireSel();
		if (sel.ro) throw new ImapError("NO", "mailbox is read-only", "READ-ONLY");
		let uids = this.store.deletedUids(sel.mb.id);
		if (byUid && set) {
			const inSet = seqSet(set, sel.uids[sel.uids.length - 1] ?? 0);
			uids = uids.filter((u) => inSet(u));
		}
		this.store.expunge(sel.mb.id, uids);
	}
}
