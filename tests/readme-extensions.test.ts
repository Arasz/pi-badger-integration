/**
 * The README's extension table is hand-maintained and must mirror `EXTENSION_DIRS`.
 *
 * A list that copies another list stays correct only while something compares them
 * (the derive-or-delete rule). This is that comparison: a new extension without a
 * README row, or a row for an extension this repo no longer ships, fails here instead
 * of drifting quietly until someone notices on the published page.
 *
 * The adapter row is the one intentional exception: `features/pi/adjustments/adapter/`
 * is vendored, not an `extensions/<name>/` directory.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXTENSION_DIRS } from "../publish.ts";

const README = readFileSync(join(import.meta.dir, "..", "README.md"), "utf-8");
const ADAPTER_ROW = "ai-badger hooks adapter";

/** First-column names of the "What you get" table, header and separator rows excluded. */
function extensionRows(): string[] {
	return README.split("\n")
		.filter((line) => line.startsWith("| ") && !line.startsWith("| Extension") && !line.startsWith("|---"))
		.map((line) => (line.split("|")[1] ?? "").trim())
		.filter((name) => name !== "");
}

describe("README extension table", () => {
	test("every shipped extension has a row", () => {
		const rows = extensionRows();
		const missing = EXTENSION_DIRS.filter((name) => !rows.includes(name));
		expect(missing).toEqual([]);
	});

	test("no row names an extension this repo does not ship", () => {
		const extra = extensionRows().filter((name) => name !== ADAPTER_ROW && !(EXTENSION_DIRS as readonly string[]).includes(name));
		expect(extra).toEqual([]);
	});

	test("the vendored adapter is named, and named as vendored", () => {
		expect(extensionRows()).toContain(ADAPTER_ROW);
		expect(README).toContain("vendored into ai-badger");
	});

	test("the table is not empty and every row says something", () => {
		const rows = extensionRows();
		expect(rows.length).toBe(EXTENSION_DIRS.length + 1); // + the adapter row
		for (const line of README.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("|---"))) {
			expect((line.split("|")[2] ?? "").trim().length).toBeGreaterThan(10);
		}
	});
});
