const NAMED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", zwnj: "", zwj: "" };
const INVISIBLES =
	/[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;

function decodeEntities(s: string): string {
	return s.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec, hex, name) => {
		if (name) return NAMED[String(name).toLowerCase()] ?? match;
		const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
		try {
			return String.fromCodePoint(cp);
		} catch {
			return "";
		}
	});
}

/**
 * Replaces `<a href>` with a Markdown link so Discord embeds keep the target.
 * The href is left entity-encoded here; decodeEntities runs over the whole string afterwards.
 */
function linkifyAnchors(s: string): string {
	return s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_all: string, attrs: string, inner: string) => {
		const label = inner.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
		const m = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
		const href = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
		if (!href || !/^(?:https?:|mailto:)/i.test(href)) return label;
		const url = href.replace(/[()\s]/g, (c) => (c === "(" ? "%28" : c === ")" ? "%29" : "%20"));
		return label && label !== url ? `[${label}](${url})` : url;
	});
}

function stripHtml(s: string): string {
	return decodeEntities(
		linkifyAnchors(
			s
				.replace(/<!--[\s\S]*?-->/g, "")
				.replace(/<(\w+)[^>]*display:\s*none[^>]*>[\s\S]*?<\/\1>/gi, "")
				.replace(/<!doctype[^>]*>/gi, "")
				.replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, ""),
		)
			.replace(/<br\s*\/?>|<\/(p|div|tr|h[1-6]|li)>/gi, "\n")
			.replace(/<[^>]+>/g, ""),
	);
}

/** Plain-text body for a Discord embed; anchors become Markdown links. */
export function cleanBody(email: { text?: string; html?: string }): string {
	const source = email.text?.trim() || email.html || "";
	const plain = /<(!doctype|html|head|body|div|table|p|br|style|meta)\b|<!--/i.test(source) ? stripHtml(source) : decodeEntities(source);
	const body = plain
		.replace(INVISIBLES, "")
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return body || "*(empty body)*";
}
