import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, openSync, fsyncSync, closeSync, writeSync, renameSync, unlinkSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseMessage, type Envelope, type Part, type Parsed } from "./mime.ts";

export const F_SEEN = 1;
export const F_ANSWERED = 2;
export const F_FLAGGED = 4;
export const F_DELETED = 8;
export const F_DRAFT = 16;

export const SYSTEM_FLAGS: [string, number][] = [
	["\\Seen", F_SEEN],
	["\\Answered", F_ANSWERED],
	["\\Flagged", F_FLAGGED],
	["\\Deleted", F_DELETED],
	["\\Draft", F_DRAFT],
];

export interface MailboxRow {
	id: number;
	name: string;
	uidvalidity: number;
	uidnext: number;
	special: string | null;
	subscribed: number;
}

export interface MessageRow {
	id: number;
	mailbox_id: number;
	uid: number;
	blob: string;
	size: number;
	internaldate: number;
	flags: number;
	keywords: string;
	modseq: number;
	rcpt: string | null;
	env: string;
	structure: string;
	h_from: string;
	h_to: string;
	h_cc: string;
	h_bcc: string;
	h_subject: string;
	h_date: number;
	msgid: string;
}

export interface NewMessage {
	raw: Uint8Array;
	flags?: number;
	keywords?: string;
	internaldate?: number;
	rcpt?: string | null;
}

const DEFAULT_MAILBOXES: [string, string | null][] = [
	["INBOX", null],
	["Drafts", "\\Drafts"],
	["Sent", "\\Sent"],
	["Trash", "\\Trash"],
	["Junk", "\\Junk"],
	["Archive", "\\Archive"],
];

export class Store extends EventEmitter {
	readonly db: Database;
	private versions = new Map<number, number>();

	constructor(readonly dir: string) {
		super();
		this.setMaxListeners(0);
		mkdirSync(join(dir, "messages"), { recursive: true });
		this.db = new Database(join(dir, "mail.db"), { create: true });
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = FULL;
			PRAGMA foreign_keys = ON;
			CREATE TABLE IF NOT EXISTS mailbox (
				id INTEGER PRIMARY KEY,
				name TEXT NOT NULL UNIQUE,
				uidvalidity INTEGER NOT NULL,
				uidnext INTEGER NOT NULL DEFAULT 1,
				special TEXT,
				subscribed INTEGER NOT NULL DEFAULT 1
			);
			CREATE TABLE IF NOT EXISTS message (
				id INTEGER PRIMARY KEY,
				mailbox_id INTEGER NOT NULL REFERENCES mailbox(id) ON DELETE CASCADE,
				uid INTEGER NOT NULL,
				blob TEXT NOT NULL,
				size INTEGER NOT NULL,
				internaldate INTEGER NOT NULL,
				flags INTEGER NOT NULL DEFAULT 0,
				keywords TEXT NOT NULL DEFAULT '',
				modseq INTEGER NOT NULL,
				rcpt TEXT,
				env TEXT NOT NULL,
				structure TEXT NOT NULL,
				h_from TEXT NOT NULL, h_to TEXT NOT NULL, h_cc TEXT NOT NULL, h_bcc TEXT NOT NULL,
				h_subject TEXT NOT NULL, h_date INTEGER NOT NULL, msgid TEXT NOT NULL,
				UNIQUE (mailbox_id, uid)
			);
			CREATE INDEX IF NOT EXISTS message_blob ON message(blob);
			CREATE INDEX IF NOT EXISTS message_mod ON message(mailbox_id, modseq);
			CREATE TABLE IF NOT EXISTS ingested (cf_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
			CREATE TABLE IF NOT EXISTS counter (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
			INSERT OR IGNORE INTO counter VALUES ('modseq', 1);
		`);
		for (const [name, special] of DEFAULT_MAILBOXES) {
			this.db
				.query("INSERT OR IGNORE INTO mailbox (name, uidvalidity, special) VALUES (?, ?, ?)")
				.run(name, Math.floor(Date.now() / 1000) + this.mailboxCount(), special);
		}
	}

	private mailboxCount(): number {
		return this.db.query<{ c: number }, []>("SELECT COUNT(*) c FROM mailbox").get()!.c;
	}

	// ---- change tracking (single process owns the DB) ----

	version(mailboxId: number): number {
		return this.versions.get(mailboxId) ?? 0;
	}

	private bump(mailboxId: number): void {
		this.versions.set(mailboxId, this.version(mailboxId) + 1);
		this.emit("change", mailboxId);
	}

	private nextModseq(): number {
		return this.db.query<{ v: number }, []>("UPDATE counter SET v = v + 1 WHERE k = 'modseq' RETURNING v").get()!.v;
	}

	highestModseq(): number {
		return this.db.query<{ v: number }, []>("SELECT v FROM counter WHERE k = 'modseq'").get()!.v;
	}

	// ---- blobs ----

	private blobPath(rel: string): string {
		return join(this.dir, "messages", rel);
	}

	private writeBlob(raw: Uint8Array): string {
		const sha = createHash("sha256").update(raw).digest("hex");
		const rel = `${sha.slice(0, 2)}/${sha}.eml`;
		const path = this.blobPath(rel);
		if (existsSync(path)) return rel;
		mkdirSync(dirname(path), { recursive: true });
		const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
		const fd = openSync(tmp, "w", 0o600);
		try {
			let off = 0;
			while (off < raw.byteLength) off += writeSync(fd, raw, off);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, path);
		return rel;
	}

	readBlob(rel: string): Buffer {
		return readFileSync(this.blobPath(rel));
	}

	// ---- mailboxes ----

	mailboxes(): MailboxRow[] {
		return this.db.query<MailboxRow, []>("SELECT * FROM mailbox ORDER BY name").all();
	}

	mailbox(name: string): MailboxRow | null {
		const n = name.toUpperCase() === "INBOX" ? "INBOX" : name;
		return this.db.query<MailboxRow, [string]>("SELECT * FROM mailbox WHERE name = ?").get(n);
	}

	mailboxById(id: number): MailboxRow | null {
		return this.db.query<MailboxRow, [number]>("SELECT * FROM mailbox WHERE id = ?").get(id);
	}

	createMailbox(name: string): MailboxRow | null {
		if (this.mailbox(name)) return null;
		this.db.query("INSERT INTO mailbox (name, uidvalidity) VALUES (?, ?)").run(name, Math.floor(Date.now() / 1000) + this.mailboxCount());
		return this.mailbox(name);
	}

	deleteMailbox(id: number): void {
		const tx = this.db.transaction(() => {
			const blobs = this.db.query<{ blob: string }, [number]>("SELECT DISTINCT blob FROM message WHERE mailbox_id = ?").all(id);
			this.db.query("DELETE FROM mailbox WHERE id = ?").run(id);
			for (const b of blobs) this.gcBlob(b.blob);
		});
		tx();
	}

	renameMailbox(id: number, name: string): void {
		this.db.query("UPDATE mailbox SET name = ? WHERE id = ?").run(name, id);
	}

	setSubscribed(id: number, on: boolean): void {
		this.db.query("UPDATE mailbox SET subscribed = ? WHERE id = ?").run(on ? 1 : 0, id);
	}

	counts(id: number): { messages: number; unseen: number; size: number } {
		return this.db
			.query<{ messages: number; unseen: number; size: number }, [number]>(
				"SELECT COUNT(*) messages, COALESCE(SUM((flags & 1) = 0), 0) unseen, COALESCE(SUM(size), 0) size FROM message WHERE mailbox_id = ?",
			)
			.get(id)!;
	}

	// ---- messages ----

	uids(mailboxId: number): number[] {
		return this.db.query<{ uid: number }, [number]>("SELECT uid FROM message WHERE mailbox_id = ? ORDER BY uid").all(mailboxId).map((r) => r.uid);
	}

	message(mailboxId: number, uid: number): MessageRow | null {
		return this.db.query<MessageRow, [number, number]>("SELECT * FROM message WHERE mailbox_id = ? AND uid = ?").get(mailboxId, uid);
	}

	changedSince(mailboxId: number, modseq: number): MessageRow[] {
		return this.db.query<MessageRow, [number, number]>("SELECT * FROM message WHERE mailbox_id = ? AND modseq > ? ORDER BY uid").all(mailboxId, modseq);
	}

	deletedUids(mailboxId: number): number[] {
		return this.db
			.query<{ uid: number }, [number]>("SELECT uid FROM message WHERE mailbox_id = ? AND (flags & 8) != 0 ORDER BY uid")
			.all(mailboxId)
			.map((r) => r.uid);
	}

	/** Stores raw message into a mailbox. Returns the new UID. Blob is fsynced before the row commits. */
	add(mailboxId: number, m: NewMessage, parsed: Parsed = parseMessage(m.raw)): { uid: number; row: MessageRow } {
		const blob = this.writeBlob(m.raw);
		const tx = this.db.transaction(() => {
			const mb = this.db.query<{ uidnext: number }, [number]>("SELECT uidnext FROM mailbox WHERE id = ?").get(mailboxId)!;
			const uid = mb.uidnext;
			this.db.query("UPDATE mailbox SET uidnext = uidnext + 1 WHERE id = ?").run(mailboxId);
			this.db
				.query(
					`INSERT INTO message (mailbox_id, uid, blob, size, internaldate, flags, keywords, modseq, rcpt, env, structure,
						h_from, h_to, h_cc, h_bcc, h_subject, h_date, msgid)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					mailboxId,
					uid,
					blob,
					m.raw.byteLength,
					m.internaldate ?? Math.floor(Date.now() / 1000),
					m.flags ?? 0,
					m.keywords ?? "",
					this.nextModseq(),
					m.rcpt ?? null,
					JSON.stringify(parsed.envelope),
					JSON.stringify(parsed.root),
					parsed.search.from,
					parsed.search.to,
					parsed.search.cc,
					parsed.search.bcc,
					parsed.search.subject,
					parsed.search.sentDate,
					parsed.search.messageId,
				);
			return uid;
		});
		const uid = tx();
		this.bump(mailboxId);
		return { uid, row: this.message(mailboxId, uid)! };
	}

	/** Atomically records the CF id and stores the message (idempotent). Returns false if already ingested. */
	ingest(cfId: string, m: NewMessage, mailbox = "INBOX"): boolean {
		if (this.db.query("SELECT 1 FROM ingested WHERE cf_id = ?").get(cfId)) return false;
		const box = this.mailbox(mailbox);
		if (!box) throw new Error(`no such mailbox: ${mailbox}`);
		const blob = this.writeBlob(m.raw);
		void blob;
		const parsed = parseMessage(m.raw);
		const tx = this.db.transaction(() => {
			this.db.query("INSERT INTO ingested (cf_id, at) VALUES (?, ?)").run(cfId, Math.floor(Date.now() / 1000));
			return this.add(box.id, m, parsed);
		});
		tx();
		return true;
	}

	copy(from: MessageRow, toMailboxId: number): number {
		const tx = this.db.transaction(() => {
			const mb = this.db.query<{ uidnext: number }, [number]>("SELECT uidnext FROM mailbox WHERE id = ?").get(toMailboxId)!;
			this.db.query("UPDATE mailbox SET uidnext = uidnext + 1 WHERE id = ?").run(toMailboxId);
			this.db
				.query(
					`INSERT INTO message (mailbox_id, uid, blob, size, internaldate, flags, keywords, modseq, rcpt, env, structure,
						h_from, h_to, h_cc, h_bcc, h_subject, h_date, msgid)
					 SELECT ?, ?, blob, size, internaldate, flags, keywords, ?, rcpt, env, structure,
						h_from, h_to, h_cc, h_bcc, h_subject, h_date, msgid FROM message WHERE id = ?`,
				)
				.run(toMailboxId, mb.uidnext, this.nextModseq(), from.id);
			return mb.uidnext;
		});
		const uid = tx();
		this.bump(toMailboxId);
		return uid;
	}

	setFlags(row: MessageRow, flags: number, keywords: string): void {
		this.db.query("UPDATE message SET flags = ?, keywords = ?, modseq = ? WHERE id = ?").run(flags, keywords, this.nextModseq(), row.id);
		this.bump(row.mailbox_id);
	}

	expunge(mailboxId: number, uids: number[]): void {
		if (uids.length === 0) return;
		const tx = this.db.transaction(() => {
			for (const uid of uids) {
				const row = this.message(mailboxId, uid);
				if (!row) continue;
				this.db.query("DELETE FROM message WHERE id = ?").run(row.id);
				this.gcBlob(row.blob);
			}
		});
		tx();
		this.bump(mailboxId);
	}

	private gcBlob(rel: string): void {
		const still = this.db.query("SELECT 1 FROM message WHERE blob = ? LIMIT 1").get(rel);
		if (still) return;
		try {
			unlinkSync(this.blobPath(rel));
		} catch {
			/* already gone */
		}
	}
}

export function rowEnvelope(r: MessageRow): Envelope {
	return JSON.parse(r.env);
}

export function rowStructure(r: MessageRow): Part {
	return JSON.parse(r.structure);
}
