import type { Config } from "./config.ts";
import { parseMessage } from "./mime.ts";
import { tagSubject } from "./rewrite.ts";
import { F_SEEN, type Store } from "./store.ts";

interface Listed {
	id: string;
	from: string;
	to: string;
	ts: number;
}

interface ListResponse {
	messages: Listed[];
	cursor: string | null;
}

const clean = (s: string) => s.replace(/[\r\n<>\0]/g, "");

/**
 * Pulls mail from the Cloudflare worker into the local store and only then deletes it remotely.
 * Order per message: fetch -> blob fsync + sqlite commit -> DELETE. A crash in between just re-fetches
 * and is deduplicated through the `ingested` table.
 *
 * Messages addressed to an address in PRIVATE_ADDRESSES stay unseen in INBOX unless their subject
 * matches TRASH_SUBJECTS; everything else is stored already read in Trash. The Discord push happens
 * in the worker and is unaffected.
 */
export class Ingest {
	private running = false;

	constructor(
		private cfg: Config,
		private store: Store,
	) {
		if (cfg.importantAddresses.size === 0) {
			console.warn("[ingest] PRIVATE_ADDRESSES is empty (check ~/data/mail/config.env): every message will be filed as read in Trash");
		}
	}

	private async api(path: string, init?: RequestInit): Promise<Response> {
		return fetch(this.cfg.cfApiUrl + path, {
			...init,
			headers: { authorization: `Bearer ${this.cfg.cfApiToken}` },
			signal: AbortSignal.timeout(60_000),
		});
	}

	async runOnce(): Promise<number> {
		let stored = 0;
		let cursor: string | null = null;
		do {
			const res = await this.api(`/v1/messages?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
			if (!res.ok) throw new Error(`list failed: HTTP ${res.status}`);
			const page: ListResponse = await res.json();
			for (const m of page.messages) {
				const got = await this.api(`/v1/messages/${m.id}`);
				if (got.status === 404) continue;
				if (!got.ok) throw new Error(`fetch ${m.id} failed: HTTP ${got.status}`);
				const body = Buffer.from(await got.arrayBuffer());
				// the stored copy gets "[To: <address>]" in front of its subject
				let tagged: Buffer = body;
				try {
					tagged = tagSubject(body, clean(m.to));
				} catch (e) {
					console.error(`[ingest] could not tag subject of ${m.id}: ${e instanceof Error ? e.message : e}`);
				}
				const raw = Buffer.concat([Buffer.from(`Return-Path: <${clean(m.from)}>\r\nDelivered-To: ${clean(m.to)}\r\n`), tagged]);
				// recipients not on the important list, and important ones whose subject matches a trash pattern, are filed already read in Trash
				const rcpt = clean(m.to);
				const important = this.cfg.importantAddresses.has(rcpt.toLowerCase());
				let subject = "";
				if (important && this.cfg.trashSubjects.length > 0) {
					try {
						subject = parseMessage(body).search.subject;
					} catch (e) {
						console.error(`[ingest] could not parse subject of ${m.id}: ${e instanceof Error ? e.message : e}`);
					}
				}
				const trash = !important || this.cfg.trashSubjects.some((p) => subject.toLowerCase().includes(p));
				const msg = { raw, rcpt: m.to, internaldate: Math.floor(m.ts / 1000), flags: trash ? F_SEEN : 0 };
				if (this.store.ingest(m.id, msg, trash ? "Trash" : "INBOX")) {
					stored++;
				}
				const del = await this.api(`/v1/messages/${m.id}`, { method: "DELETE" });
				if (!del.ok) throw new Error(`delete ${m.id} failed: HTTP ${del.status}`);
			}
			cursor = page.cursor;
		} while (cursor);
		return stored;
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		void (async () => {
			let backoff = 0;
			for (;;) {
				try {
					const n = await this.runOnce();
					if (n > 0) console.log(`[ingest] stored ${n} message(s)`);
					backoff = 0;
				} catch (e) {
					backoff = Math.min(backoff ? backoff * 2 : this.cfg.pollSeconds, 300);
					console.error(`[ingest] ${e instanceof Error ? e.message : e} (retry in ${backoff}s)`);
				}
				await Bun.sleep((backoff || this.cfg.pollSeconds) * 1000);
			}
		})();
	}
}
