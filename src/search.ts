import { bodyText, decodeWords, headerText, parseHeaders, type Part } from "./mime.ts";
import { F_ANSWERED, F_DELETED, F_DRAFT, F_FLAGGED, F_SEEN, rowStructure, type MessageRow } from "./store.ts";
import { ImapError, parseSearchDate, seqSet, text, utf8, type Tok } from "./imap-parse.ts";

export interface SearchRow {
	row: MessageRow;
	seq: number;
	raw: () => Buffer;
}

export type Pred = (r: SearchRow) => boolean;

const DAY = 86400;
const dayOf = (unix: number) => Math.floor(unix / DAY) * DAY;

export function compileSearch(toks: Tok[], maxSeq: number, maxUid: number): Pred {
	const state = { i: 0 };
	// optional CHARSET prefix (we always compare as unicode)
	if (toks[0]?.k === "atom" && toks[0].v.toUpperCase() === "CHARSET") state.i = 2;
	const preds: Pred[] = [];
	while (state.i < toks.length) preds.push(parseKey(toks, state, maxSeq, maxUid));
	return (r) => preds.every((p) => p(r));
}

const flagPred = (bit: number, want: boolean): Pred => (r) => ((r.row.flags & bit) !== 0) === want;
const contains = (hay: string, needle: string) => hay.toLowerCase().includes(needle.toLowerCase());

function parseKey(toks: Tok[], st: { i: number }, maxSeq: number, maxUid: number): Pred {
	const t = toks[st.i++];
	if (!t) throw new ImapError("BAD", "incomplete SEARCH");
	if (t.k === "list") {
		const sub = t.v;
		const inner = { i: 0 };
		const ps: Pred[] = [];
		while (inner.i < sub.length) ps.push(parseKey(sub, inner, maxSeq, maxUid));
		return (r) => ps.every((p) => p(r));
	}
	const arg = () => utf8(text(toks[st.i++]));
	const key = t.v.toUpperCase();
	switch (key) {
		case "ALL":
			return () => true;
		case "ANSWERED":
			return flagPred(F_ANSWERED, true);
		case "UNANSWERED":
			return flagPred(F_ANSWERED, false);
		case "DELETED":
			return flagPred(F_DELETED, true);
		case "UNDELETED":
			return flagPred(F_DELETED, false);
		case "DRAFT":
			return flagPred(F_DRAFT, true);
		case "UNDRAFT":
			return flagPred(F_DRAFT, false);
		case "FLAGGED":
			return flagPred(F_FLAGGED, true);
		case "UNFLAGGED":
			return flagPred(F_FLAGGED, false);
		case "SEEN":
			return flagPred(F_SEEN, true);
		case "UNSEEN":
		case "NEW":
			return flagPred(F_SEEN, false);
		case "OLD":
		case "RECENT":
			return key === "OLD" ? () => true : () => false;
		case "KEYWORD": {
			const k = arg().toLowerCase();
			return (r) => r.row.keywords.toLowerCase().split(" ").includes(k);
		}
		case "UNKEYWORD": {
			const k = arg().toLowerCase();
			return (r) => !r.row.keywords.toLowerCase().split(" ").includes(k);
		}
		case "FROM": {
			const v = arg();
			return (r) => contains(r.row.h_from, v);
		}
		case "TO": {
			const v = arg();
			return (r) => contains(r.row.h_to, v);
		}
		case "CC": {
			const v = arg();
			return (r) => contains(r.row.h_cc, v);
		}
		case "BCC": {
			const v = arg();
			return (r) => contains(r.row.h_bcc, v);
		}
		case "SUBJECT": {
			const v = arg();
			return (r) => contains(r.row.h_subject, v);
		}
		case "HEADER": {
			const name = arg().toLowerCase();
			const v = arg();
			return (r) => {
				const raw = r.raw();
				const root: Part = rowStructure(r.row);
				const vals = parseHeaders(Buffer.from(raw.subarray(root.hs, root.he)).toString("latin1")).get(name) ?? [];
				return v === "" ? vals.length > 0 : vals.some((x) => contains(decodeWords(x), v));
			};
		}
		case "BODY": {
			const v = arg();
			return (r) => contains(bodyText(r.raw(), rowStructure(r.row)), v);
		}
		case "TEXT": {
			const v = arg();
			return (r) => {
				const root = rowStructure(r.row);
				const raw = r.raw();
				return contains(headerText(raw, root), v) || contains(bodyText(raw, root), v);
			};
		}
		case "LARGER": {
			const n = Number(arg());
			return (r) => r.row.size > n;
		}
		case "SMALLER": {
			const n = Number(arg());
			return (r) => r.row.size < n;
		}
		case "BEFORE": {
			const d = parseSearchDate(arg());
			return (r) => dayOf(r.row.internaldate) < d;
		}
		case "ON": {
			const d = parseSearchDate(arg());
			return (r) => dayOf(r.row.internaldate) === d;
		}
		case "SINCE": {
			const d = parseSearchDate(arg());
			return (r) => dayOf(r.row.internaldate) >= d;
		}
		case "SENTBEFORE": {
			const d = parseSearchDate(arg());
			return (r) => dayOf(r.row.h_date || r.row.internaldate) < d;
		}
		case "SENTON": {
			const d = parseSearchDate(arg());
			return (r) => dayOf(r.row.h_date || r.row.internaldate) === d;
		}
		case "SENTSINCE": {
			const d = parseSearchDate(arg());
			return (r) => dayOf(r.row.h_date || r.row.internaldate) >= d;
		}
		case "UID": {
			const set = seqSet(arg(), maxUid);
			return (r) => set(r.row.uid);
		}
		case "NOT": {
			const p = parseKey(toks, st, maxSeq, maxUid);
			return (r) => !p(r);
		}
		case "OR": {
			const a = parseKey(toks, st, maxSeq, maxUid);
			const b = parseKey(toks, st, maxSeq, maxUid);
			return (r) => a(r) || b(r);
		}
		default: {
			if (/^[\d*:,]+$/.test(t.v)) {
				const set = seqSet(t.v, maxSeq);
				return (r) => set(r.seq);
			}
			throw new ImapError("BAD", `unknown SEARCH key ${t.v}`);
		}
	}
}
