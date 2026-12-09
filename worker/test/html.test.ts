import { describe, expect, test } from "bun:test";
import { cleanBody } from "../src/html.ts";

describe("cleanBody", () => {
	test("turns anchors into Markdown links", () => {
		const html = '<p>Thanks.</p><p><a href="https://example.com/u?x=1&amp;y=2">Unsubscribe</a></p>';
		expect(cleanBody({ html })).toBe("Thanks.\n[Unsubscribe](https://example.com/u?x=1&y=2)");
	});

	test("keeps nested inline markup out of the label", () => {
		const html = '<div><a href="https://e.com/go"><span style="color:red">Claim</span> offer</a></div>';
		expect(cleanBody({ html })).toBe("[Claim offer](https://e.com/go)");
	});

	test("encodes parentheses and spaces in the target", () => {
		const html = '<div><a href="https://e.com/a(b) c">x</a></div>';
		expect(cleanBody({ html })).toBe("[x](https://e.com/a%28b%29%20c)");
	});

	test("drops anchors without a usable href", () => {
		expect(cleanBody({ html: '<div><a name="top">here</a></div>' })).toBe("here");
		expect(cleanBody({ html: '<div><a href="javascript:alert(1)">click</a></div>' })).toBe("click");
	});

	test("leaves plain text bodies alone", () => {
		expect(cleanBody({ text: "see https://e.com for more" })).toBe("see https://e.com for more");
	});
});
