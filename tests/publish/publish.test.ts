/**
 * Tests for publish.ts's generic extension-directory model (package P2 of
 * docs/plans/2026-extension-directory-packages.md).
 *
 * SAFETY: every test here aims directoryTarget/drifts/main at injected TEMP
 * fixture trees (mkdtemp under os.tmpdir). Nothing in this file may touch the
 * real ~/.pi/agent/extensions/. There are exactly two safe call shapes:
 *   (1) --check with injected targets, or an argument combination that refuses
 *       before any filesystem access;
 *   (2) install with injected targets AND an injected userExtensionsDir
 *       (retired-dir handling reads and removes user scope).
 * The repo's real extensions/ dir is never a destination. --check must stay
 * read-only, and the tests pin that at the fixture level — including for the
 * retired directory.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ADAPTER_FILES, aiBadgerDrift, directoryTarget, drifts, main, type InstallDeps } from "../../publish.ts";

/** The repo root — for reading canonical SOURCE trees only (never a destination). */
function rootDir(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

const cleanup: string[] = [];
afterEach(() => {
	while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanup.push(dir);
	return dir;
}

/** A fresh { root, userDir } pair to inject into directoryTarget — both temp dirs. */
function fixture(): { root: string; userDir: string } {
	return { root: tempDir("publish-p2-root-"), userDir: tempDir("publish-p2-user-") };
}

function writeTree(base: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(base, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}
}

function extensionSource(root: string, name: string): string {
	return join(root, "extensions", name);
}

function allFilesUnder(base: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(base, { withFileTypes: true })) {
		const full = join(base, entry.name);
		if (entry.isDirectory()) out.push(...allFilesUnder(full));
		else out.push(full);
	}
	return out;
}

const EXTRA_SUFFIX = " — delete it, or add it to canonical and ship it";
function extraFileProblem(file: string): string {
	return `extra file at destination (not canonical): ${file}${EXTRA_SUFFIX}`;
}

function captureConsole(): { lines: string[]; restore(): void } {
	const lines: string[] = [];
	const originals = { log: console.log, warn: console.warn, error: console.error };
	for (const key of ["log", "warn", "error"] as const) {
		console[key] = (...args: unknown[]) => lines.push(args.map(String).join(" "));
	}
	return { lines, restore: () => Object.assign(console, originals) };
}

describe("directoryTarget: one pair per non-node_modules file, recursively", () => {
	test("derives flat files, a nested subdir, and excludes the node_modules subtree", () => {
		const { root, userDir } = fixture();
		const src = extensionSource(root, "pi-cron");
		writeTree(src, {
			"index.ts": "export default {};",
			"package.json": '{ "name": "fixture" }',
			"config.ts": "export const a = 1;",
			"run-job.ts": "export const b = 2;",
			"nested/deep/helper.ts": "export const c = 3;",
			"node_modules/dep/index.js": "module.exports = 1;",
			"node_modules/dep/package.json": "{}",
		});

		const target = directoryTarget("pi-cron", { root, userDir });

		const rels = target.pairs.map((p) => relative(src, p.source)).sort();
		expect(rels).toEqual(["config.ts", "index.ts", "nested/deep/helper.ts", "package.json", "run-job.ts"]);
		for (const p of target.pairs) {
			expect(p.destination).toBe(join(userDir, "pi-cron", relative(src, p.source)));
		}
		expect(target.ownedDir).toBe(join(userDir, "pi-cron"));
		expect(target.pairs.some((p) => p.source.includes("node_modules"))).toBe(false);
		expect(target.pairs.some((p) => p.destination.includes("node_modules"))).toBe(false);
	});
});

describe("extra-file check: the node_modules subtree is exempt, nested strays are not", () => {
	test("a populated destination node_modules is never flagged as extra", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), {
			"index.ts": "A;",
			"package.json": "{}",
			"nested/keep.ts": "K;",
		});
		const dest = join(userDir, "pi-cron");
		writeTree(dest, {
			"index.ts": "A;",
			"package.json": "{}",
			"nested/keep.ts": "K;",
			"node_modules/dep/index.js": "runtime dep bytes",
			"node_modules/dep/nested/deeper.js": "more dep bytes",
		});

		const { problems, warnings } = drifts(directoryTarget("pi-cron", { root, userDir }));

		expect(problems).toEqual([]);
		// node_modules present on BOTH sides → nothing to warn about either
		expect(warnings).toEqual([]);
	});

	test("nested non-node_modules strays ARE flagged, alongside top-level ones", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;", "package.json": "{}" });
		const dest = join(userDir, "pi-cron");
		writeTree(dest, {
			"index.ts": "A;",
			"package.json": "{}",
			"node_modules/leftover.js": "exempt derived state",
			"stale.ts": "top-level stray",
			"nested/stale.ts": "nested stray",
		});

		const { problems } = drifts(directoryTarget("pi-cron", { root, userDir }));

		expect([...problems].sort()).toEqual(
			[extraFileProblem(join(dest, "nested/stale.ts")), extraFileProblem(join(dest, "stale.ts"))].sort(),
		);
	});
});

describe("drifts classification: problems vs warnings", () => {
	test("missing, byte-differing, and extra canonical files each land in problems", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), {
			"index.ts": "A;",
			"package.json": "{}",
			"nested/keep.ts": "K;",
			"node_modules/dep/index.js": "dep",
		});
		const dest = join(userDir, "pi-cron");
		writeTree(dest, {
			"index.ts": "DIFFERENT BYTES;", // byte-differing
			"nested/keep.ts": "K;", // in sync
			"stowaway.ts": "extra",
			// package.json absent at destination → missing
		});

		const { problems } = drifts(directoryTarget("pi-cron", { root, userDir }));

		expect([...problems].sort()).toEqual(
			[
				`not installed: ${join(dest, "package.json")}`,
				`differs: ${join(dest, "index.ts")}`,
				extraFileProblem(join(dest, "stowaway.ts")),
			].sort(),
		);
	});

	test("absent destination node_modules is a warning, never a problem", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), {
			"index.ts": "A;",
			"package.json": "{}",
			"node_modules/dep/index.js": "dep",
		});
		const dest = join(userDir, "pi-cron");
		writeTree(dest, { "index.ts": "A;", "package.json": "{}" });

		const { problems, warnings } = drifts(directoryTarget("pi-cron", { root, userDir }));

		expect(problems).toEqual([]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(join(dest, "node_modules"));
	});
});

describe("CLI contract", () => {
	test("--check combined with --ai-badger is refused (exit 1)", () => {
		expect(main(["--check", "--ai-badger", "/tmp/irrelevant"])).toBe(1);
	});

	test("--ai-badger without a path is refused (exit 1)", () => {
		expect(main(["--ai-badger"])).toBe(1);
	});

	test("--check combined with --from-ai-badger is refused (exit 1)", () => {
		expect(main(["--check", "--from-ai-badger", "/tmp/irrelevant"])).toBe(1);
	});

	test("--from-ai-badger without a path is refused (exit 1)", () => {
		expect(main(["--from-ai-badger"])).toBe(1);
	});

	test("warnings never make --check fatal; problems do", () => {
		const warning = fixture();
		writeTree(extensionSource(warning.root, "pi-cron"), {
			"index.ts": "A;",
			"node_modules/dep/index.js": "dep",
		});
		writeTree(join(warning.userDir, "pi-cron"), { "index.ts": "A;" }); // no node_modules → warning only
		const captured = captureConsole();
		try {
			expect(main(["--check"], { targets: [directoryTarget("pi-cron", warning)], userExtensionsDir: warning.userDir })).toBe(0);
			expect(captured.lines.join("\n")).toContain(join(warning.userDir, "pi-cron", "node_modules"));
		} finally {
			captured.restore();
		}

		const problem = fixture();
		writeTree(extensionSource(problem.root, "pi-cron"), { "index.ts": "A;" });
		// destination never created → "not installed" problem → non-zero exit
		expect(main(["--check"], { targets: [directoryTarget("pi-cron", problem)], userExtensionsDir: problem.userDir })).toBe(1);
	});

	test("--check is read-only: an out-of-sync fixture gains no files and no .publishing strays", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;", "package.json": "{}" });
		const dest = join(userDir, "pi-cron");
		writeTree(dest, { "index.ts": "STALE;" });

		const captured = captureConsole();
		try {
			expect(main(["--check"], { targets: [directoryTarget("pi-cron", { root, userDir })], userExtensionsDir: userDir })).toBe(1);
		} finally {
			captured.restore();
		}
		expect(readFileSync(join(dest, "index.ts"), "utf8")).toBe("STALE;");
		expect(readdirSync(dest)).toEqual(["index.ts"]);
	});
});

// Beyond the plan's ①–④ list (added because the AC "install writes every
// non-node_modules file … with .publishing-<pid> staging" and the loud
// absent-node_modules warning have no other coverage). Same safety rule:
// main() runs with INJECTED targets whose destinations are temp dirs.
describe("install (into injected temp targets)", () => {
	test("writes every canonical file recursively, copies node_modules recursively, leaves no strays", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), {
			"index.ts": "A;",
			"package.json": "{}",
			"nested/deep/helper.ts": "H;",
			"node_modules/dep/index.js": "dep bytes",
			"node_modules/dep/sub/deeper.js": "deep dep bytes",
		});
		const captured = captureConsole();
		try {
			expect(main([], { targets: [directoryTarget("pi-cron", { root, userDir })], userExtensionsDir: userDir })).toBe(0);
		} finally {
			captured.restore();
		}

		const dest = join(userDir, "pi-cron");
		expect(readFileSync(join(dest, "index.ts"), "utf8")).toBe("A;");
		expect(readFileSync(join(dest, "package.json"), "utf8")).toBe("{}");
		expect(readFileSync(join(dest, "nested/deep/helper.ts"), "utf8")).toBe("H;");
		expect(readFileSync(join(dest, "node_modules/dep/index.js"), "utf8")).toBe("dep bytes");
		expect(readFileSync(join(dest, "node_modules/dep/sub/deeper.js"), "utf8")).toBe("deep dep bytes");
		expect(allFilesUnder(dest).some((f) => f.includes(".publishing-"))).toBe(false);
	});

	test("absent source node_modules publishes without deps but warns loudly", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;" });
		const captured = captureConsole();
		let code: number;
		try {
			code = main([], { targets: [directoryTarget("pi-cron", { root, userDir })], userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}
		expect(code).toBe(0);
		expect(captured.lines.join("\n")).toContain("WITHOUT node_modules");
	});
});

// Auto-install model: a source dir with a package.json but no node_modules gets one
// automatic `bun install` on the install path only. Every test stubs the runner —
// none of these may hit the network — and the --check test pins that the read-only
// contract survives the new phase.
describe("auto-install: a missing node_modules gets one bun install before shipping", () => {
	test("runs the installer in the source dir when package.json is present, then ships the fresh deps", () => {
		const { root, userDir } = fixture();
		const src = extensionSource(root, "pi-cron");
		writeTree(src, { "index.ts": "A;", "package.json": '{ "dependencies": { "x": "*" } }' });
		const installedIn: string[] = [];
		const runInstall: InstallDeps = (dir) => {
			installedIn.push(dir);
			writeTree(join(dir, "node_modules/x"), { "index.js": "dep bytes" });
		};
		const captured = captureConsole();
		let code: number;
		try {
			code = main([], { targets: [directoryTarget("pi-cron", { root, userDir })], runInstall, userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}

		expect(code).toBe(0);
		expect(installedIn).toEqual([src]);
		// installTarget re-lists node_modules at copy time, so post-install deps ship
		expect(readFileSync(join(userDir, "pi-cron/node_modules/x/index.js"), "utf8")).toBe("dep bytes");
		expect(captured.lines.join("\n")).toContain("running bun install automatically");
	});

	test("skips the installer without a package.json — nothing to install, loud warning remains", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;" });
		let called = 0;
		const runInstall: InstallDeps = () => {
			called += 1;
		};
		const captured = captureConsole();
		let code: number;
		try {
			code = main([], { targets: [directoryTarget("pi-cron", { root, userDir })], runInstall, userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}

		expect(code).toBe(0);
		expect(called).toBe(0);
		expect(captured.lines.join("\n")).toContain("WITHOUT node_modules");
	});

	test("a failed install is never fatal — degrades to the loud shipping warning", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;", "package.json": "{}" });
		const runInstall: InstallDeps = () => {
			throw new Error("offline");
		};
		const captured = captureConsole();
		let code: number;
		try {
			code = main([], { targets: [directoryTarget("pi-cron", { root, userDir })], runInstall, userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}

		expect(code).toBe(0);
		const out = captured.lines.join("\n");
		expect(out).toContain("automatic bun install failed");
		expect(out).toContain("offline");
		expect(out).toContain("WITHOUT node_modules");
	});

	test("node_modules already present → the installer is not called and existing deps ship", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), {
			"index.ts": "A;",
			"package.json": "{}",
			"node_modules/dep/index.js": "existing dep",
		});
		let called = 0;
		const runInstall: InstallDeps = () => {
			called += 1;
		};
		const captured = captureConsole();
		let code: number;
		try {
			code = main([], { targets: [directoryTarget("pi-cron", { root, userDir })], runInstall, userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}

		expect(code).toBe(0);
		expect(called).toBe(0);
		expect(readFileSync(join(userDir, "pi-cron/node_modules/dep/index.js"), "utf8")).toBe("existing dep");
	});

	test("--check never runs the installer (read-only contract holds under the new phase)", () => {
		const { root, userDir } = fixture();
		const src = extensionSource(root, "pi-cron");
		writeTree(src, { "index.ts": "A;", "package.json": "{}" });
		writeTree(join(userDir, "pi-cron"), { "index.ts": "A;" }); // package.json missing at dest → fatal problem
		const runInstall: InstallDeps = () => {
			throw new Error("--check must never install");
		};
		const captured = captureConsole();
		try {
			expect(main(["--check"], { targets: [directoryTarget("pi-cron", { root, userDir })], runInstall, userExtensionsDir: userDir })).toBe(1);
		} finally {
			captured.restore();
		}

		expect(captured.lines.join("\n")).not.toContain("--check must never install");
		expect(readdirSync(src).sort()).toEqual(["index.ts", "package.json"]); // source gained no node_modules
	});
});

// Retired-dir handling (ADR Decision §2): pi discovers EVERY directory under
// ~/.pi/agent/extensions/, so a leftover pi-mcp-tools keeps the fork armed next
// to native MCP. --check reports it as a fatal problem; install removes it,
// announced. Only RETIRED_EXTENSION_DIRS entries may ever be removed — never a
// generic sweep of the user-scope neighbours publish does not own.
describe("retired extension directories (pi-mcp-tools → pi's built-in MCP)", () => {
	test("--check reports a retired extension directory at user scope as a fatal problem naming the fix", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;" });
		writeTree(join(userDir, "pi-cron"), { "index.ts": "A;" }); // in sync → the retired dir is the only problem
		writeTree(join(userDir, "pi-mcp-tools"), { "index.ts": "leftover fork" });
		const captured = captureConsole();
		let code: number;
		try {
			code = main(["--check"], { targets: [directoryTarget("pi-cron", { root, userDir })], userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}

		expect(code).toBe(1);
		const out = captured.lines.join("\n");
		expect(out).toContain("OUT OF SYNC");
		expect(out).toContain(join(userDir, "pi-mcp-tools"));
		expect(out).toContain("retired extension directory");
		expect(out).toContain("bun publish.ts");
	});

	test("install removes the retired extension directory from user scope and announces it", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;" });
		writeTree(join(userDir, "pi-mcp-tools"), {
			"index.ts": "leftover fork",
			"nested/deep.ts": "nested leftover",
		});
		const captured = captureConsole();
		let code: number;
		try {
			code = main([], { targets: [directoryTarget("pi-cron", { root, userDir })], userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}

		expect(code).toBe(0);
		expect(existsSync(join(userDir, "pi-mcp-tools"))).toBe(false);
		expect(captured.lines.join("\n")).toContain(
			`removing retired extension directory ${join(userDir, "pi-mcp-tools")} (pi-mcp-tools was replaced by pi's built-in MCP support)`,
		);
	});

	test("install removes the adapter's retired mem-status.ts and keeps the rest of the directory", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;" });
		writeTree(join(userDir, "ai-badger"), { "index.ts": "adapter", "mem-status.ts": "retired footer" });
		const captured = captureConsole();
		let code: number;
		try {
			code = main([], { targets: [directoryTarget("pi-cron", { root, userDir })], userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}

		expect(code).toBe(0);
		expect(existsSync(join(userDir, "ai-badger", "mem-status.ts"))).toBe(false);
		expect(readFileSync(join(userDir, "ai-badger", "index.ts"), "utf8")).toBe("adapter");
		expect(ADAPTER_FILES as readonly string[]).not.toContain("mem-status.ts");
	});

	test("install leaves an unrelated directory at user scope untouched", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;" });
		writeTree(join(userDir, "someone-elses-extension"), { "index.ts": "keep me" });
		const captured = captureConsole();
		let code: number;
		try {
			code = main([], { targets: [directoryTarget("pi-cron", { root, userDir })], userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}

		expect(code).toBe(0);
		expect(readFileSync(join(userDir, "someone-elses-extension", "index.ts"), "utf8")).toBe("keep me");
	});

	test("--check never removes the retired directory (read-only)", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;" });
		writeTree(join(userDir, "pi-cron"), { "index.ts": "A;" }); // in sync → exit 1 comes from the retired dir
		writeTree(join(userDir, "pi-mcp-tools"), { "index.ts": "leftover fork" });
		const captured = captureConsole();
		let code: number;
		try {
			code = main(["--check"], { targets: [directoryTarget("pi-cron", { root, userDir })], userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}

		expect(code).toBe(1);
		expect(readFileSync(join(userDir, "pi-mcp-tools", "index.ts"), "utf8")).toBe("leftover fork");
		expect(readdirSync(join(userDir, "pi-mcp-tools"))).toEqual(["index.ts"]);
	});

	test("EXTENSION_DIRS no longer lists pi-mcp-tools", async () => {
		const { EXTENSION_DIRS: dirs, RETIRED_EXTENSIONS } = await import("../../publish.ts");
		expect(dirs).not.toContain("pi-mcp-tools");
		expect(Object.keys(RETIRED_EXTENSIONS)).toContain("pi-mcp-tools");
	});
});

// The stock `rtk init --agent pi --global` file is a loose ~/.pi/agent/extensions/rtk.ts;
// left next to the shipped rtk/ directory it would register a second tool_call handler.
describe("retired loose extension file (rtk.ts → rtk/ directory)", () => {
	test("EXTENSION_DIRS ships rtk and rtk.ts is retired", async () => {
		const { EXTENSION_DIRS: dirs, RETIRED_EXTENSIONS } = await import("../../publish.ts");
		expect(dirs).toContain("rtk");
		expect(Object.keys(RETIRED_EXTENSIONS)).toContain("rtk.ts");
	});

	test("install removes a loose rtk.ts and announces it as a file", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;" });
		writeTree(userDir, { "rtk.ts": "stock rtk extension" });
		const captured = captureConsole();
		let code: number;
		try {
			code = main([], { targets: [directoryTarget("pi-cron", { root, userDir })], userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}

		expect(code).toBe(0);
		expect(existsSync(join(userDir, "rtk.ts"))).toBe(false);
		expect(captured.lines.join("\n")).toContain(`removing retired extension file ${join(userDir, "rtk.ts")}`);
	});

	test("--check reports a loose rtk.ts as fatal and leaves it in place", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "pi-cron"), { "index.ts": "A;" });
		writeTree(join(userDir, "pi-cron"), { "index.ts": "A;" });
		writeTree(userDir, { "rtk.ts": "stock rtk extension" });
		const captured = captureConsole();
		let code: number;
		try {
			code = main(["--check"], { targets: [directoryTarget("pi-cron", { root, userDir })], userExtensionsDir: userDir });
		} finally {
			captured.restore();
		}

		expect(code).toBe(1);
		expect(captured.lines.join("\n")).toContain(`retired extension file still installed: ${join(userDir, "rtk.ts")}`);
		expect(readFileSync(join(userDir, "rtk.ts"), "utf8")).toBe("stock rtk extension");
	});
});

describe("dotfiles ship as canonical pairs (P2 capability markers)", () => {
	test("directoryTarget picks dotfiles up as pairs — a marker must install to user scope", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "session-signals"), {
			"index.ts": "export default {};",
			".ai-badger-capability-project-scope-mcp": "marker bytes",
		});

		const target = directoryTarget("session-signals", { root, userDir });
		const markerPair = target.pairs.find((p) => p.source.endsWith(".ai-badger-capability-project-scope-mcp"));
		expect(markerPair).toBeDefined();
		expect(markerPair!.destination).toBe(join(userDir, "session-signals", ".ai-badger-capability-project-scope-mcp"));
	});

	test("--check treats a missing dotfile at destination as a fatal problem (canonical pair, not an extra)", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "session-signals"), {
			"index.ts": "export default {};",
			".ai-badger-capability-project-scope-mcp": "marker bytes",
		});
		// destination has the code file but NOT the marker
		writeTree(join(userDir, "session-signals"), { "index.ts": "export default {};" });

		const report = drifts(directoryTarget("session-signals", { root, userDir }));
		expect(report.problems).toHaveLength(1);
		expect(report.problems[0]).toContain(".ai-badger-capability-project-scope-mcp");
		expect(report.problems[0]).toContain("not installed");
	});

	test("a dotfile at destination that is NOT canonical is still flagged as extra", () => {
		const { root, userDir } = fixture();
		writeTree(extensionSource(root, "session-signals"), { "index.ts": "export default {};" });
		writeTree(join(userDir, "session-signals"), {
			"index.ts": "export default {};",
			".some-stray-dotfile": "stray",
		});

		const report = drifts(directoryTarget("session-signals", { root, userDir }));
		expect(report.problems.some((p) => p.includes(".some-stray-dotfile"))).toBe(true);
	});
});

describe("adapter capability marker (P2)", () => {
	test("ADAPTER_FILES carries .ai-badger-capability-resources-discover (installed at user scope, gated on by the adjustments)", () => {
		expect(ADAPTER_FILES).toContain(".ai-badger-capability-resources-discover");
	});

	test("the canonical adapter dir matches ADAPTER_FILES exactly (add a file ⇒ list it; list a file ⇒ ship it)", () => {
		const adapterDir = join(rootDir(), "features", "pi", "adjustments", "adapter");
		const onDisk = readdirSync(adapterDir).sort();
		expect(onDisk).toEqual([...ADAPTER_FILES].sort());
	});
});

describe("installedMarker: per-install version state for update-check", () => {
	test("tagged checkout records the exact tag plus sha", async () => {
		const { execFileSync } = await import("node:child_process");
		const repo = tempDir("publish-marker-repo-");
		const agentDir = tempDir("publish-marker-agent-");
		execFileSync("git", ["init", "-q", repo]);
		execFileSync("git", ["-C", repo, "config", "user.email", "t@t"]);
		execFileSync("git", ["-C", repo, "config", "user.name", "t"]);
		writeFileSync(join(repo, "f.txt"), "x");
		execFileSync("git", ["-C", repo, "add", "."]);
		execFileSync("git", ["-C", repo, "commit", "-qm", "init"]);
		execFileSync("git", ["-C", repo, "tag", "v1.2.3"]);
		const { installedMarker, writeInstalledMarker } = await import("../../publish.ts");
		const marker = installedMarker(repo, agentDir);
		expect(marker.path).toBe(join(agentDir, "update-check", "installed.json"));
		expect(JSON.parse(marker.content).version).toBe("v1.2.3");
		writeInstalledMarker(repo, agentDir);
		const written = JSON.parse(readFileSync(marker.path, "utf8"));
		expect(written.version).toBe("v1.2.3");
		expect(typeof written.sha).toBe("string");
	});

	test("untagged checkout records null version (guidance path, never fatal)", async () => {
		const { installedMarker, writeInstalledMarker } = await import("../../publish.ts");
		const agentDir = tempDir("publish-marker-agent-");
		const marker = installedMarker(tempDir("publish-marker-empty-"), agentDir);
		expect(JSON.parse(marker.content).version).toBeNull();
		expect(() => writeInstalledMarker(tempDir("publish-marker-empty-"), agentDir)).not.toThrow();
	});

	test("tagged checkout records describe --long alongside the exact tag", async () => {
		const { execFileSync } = await import("node:child_process");
		const repo = tempDir("publish-marker-describe-tagged-");
		const agentDir = tempDir("publish-marker-agent-");
		execFileSync("git", ["init", "-q", repo]);
		execFileSync("git", ["-C", repo, "config", "user.email", "t@t"]);
		execFileSync("git", ["-C", repo, "config", "user.name", "t"]);
		writeFileSync(join(repo, "f.txt"), "x");
		execFileSync("git", ["-C", repo, "add", "."]);
		execFileSync("git", ["-C", repo, "commit", "-qm", "init"]);
		execFileSync("git", ["-C", repo, "tag", "v1.2.3"]);
		const { installedMarker } = await import("../../publish.ts");
		const written = JSON.parse(installedMarker(repo, agentDir).content);
		expect(written.version).toBe("v1.2.3");
		expect(written.describe).toMatch(/^v1\.2\.3-0-g[0-9a-f]+$/);
	});

	test("untagged checkout with reachable tags records null version plus describe distance", async () => {
		const { execFileSync } = await import("node:child_process");
		const repo = tempDir("publish-marker-describe-ahead-");
		const agentDir = tempDir("publish-marker-agent-");
		execFileSync("git", ["init", "-q", repo]);
		execFileSync("git", ["-C", repo, "config", "user.email", "t@t"]);
		execFileSync("git", ["-C", repo, "config", "user.name", "t"]);
		writeFileSync(join(repo, "f.txt"), "x");
		execFileSync("git", ["-C", repo, "add", "."]);
		execFileSync("git", ["-C", repo, "commit", "-qm", "init"]);
		execFileSync("git", ["-C", repo, "tag", "v0.1.0"]);
		writeFileSync(join(repo, "g.txt"), "y");
		execFileSync("git", ["-C", repo, "add", "."]);
		execFileSync("git", ["-C", repo, "commit", "-qm", "second"]);
		const { installedMarker } = await import("../../publish.ts");
		const written = JSON.parse(installedMarker(repo, agentDir).content);
		expect(written.version).toBeNull();
		expect(written.describe).toMatch(/^v0\.1\.0-1-g[0-9a-f]+$/);
	});

	test("checkout with no tags at all records null describe (tagless guidance path)", async () => {
		const { execFileSync } = await import("node:child_process");
		const repo = tempDir("publish-marker-describe-none-");
		const agentDir = tempDir("publish-marker-agent-");
		execFileSync("git", ["init", "-q", repo]);
		execFileSync("git", ["-C", repo, "config", "user.email", "t@t"]);
		execFileSync("git", ["-C", repo, "config", "user.name", "t"]);
		writeFileSync(join(repo, "f.txt"), "x");
		execFileSync("git", ["-C", repo, "add", "."]);
		execFileSync("git", ["-C", repo, "commit", "-qm", "init"]);
		const { installedMarker } = await import("../../publish.ts");
		const written = JSON.parse(installedMarker(repo, agentDir).content);
		expect(written.version).toBeNull();
		expect(written.describe).toBeNull();
		expect(typeof written.sha).toBe("string");
	});
});

describe("extension registry (PKG-4)", () => {
	test("EXTENSION_DIRS no longer lists the RAG extensions (moved to ai-raccoon-integrations)", async () => {
		const { EXTENSION_DIRS } = await import("../../publish.ts");
		expect(EXTENSION_DIRS).not.toContain("query-pipeline");
		expect(EXTENSION_DIRS).not.toContain("mem-based-rag");
	});

	test("every EXTENSION_DIRS entry exists as a canonical directory with an index.ts", async () => {
		const { EXTENSION_DIRS } = await import("../../publish.ts");
		const root = rootDir();
		for (const name of EXTENSION_DIRS) {
			expect(existsSync(join(root, "extensions", name, "index.ts"))).toBe(true);
		}
	});
});

/**
 * The shipping copy of the adapter must be the ai-badger checkout's copy.
 *
 * The adapter this repo installs is the one pi loads. PR #638 (ai-badger 0.210.0)
 * fixed the memory-first gate's delivery in ai-badger's copy of the adapter; that fix
 * never reached the copy that ships, because the only tool moved canonical → ai-badger
 * and nothing ever moved the other way. Every live pi session kept delivering the
 * gate's result as a user-role message — the exact defect 0.210.0 fixed.
 *
 * So: the check compares the two, and the missing direction exists.
 */
describe("the adapter mirrors the ai-badger checkout", () => {
	/** A fake ai-badger checkout with an adapter dir holding *files*. */
	function aiBadgerCheckout(files: Record<string, string>): string {
		const root = mkdtempSync(join(tmpdir(), "aib-"));
		cleanup.push(root);
		const dir = join(root, "features/pi/adjustments/adapter");
		mkdirSync(dir, { recursive: true });
		for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
		return root;
	}

	/** The canonical adapter's bytes, as the check sees them. */
	function canonicalAdapter(): Record<string, string> {
		const dir = join(rootDir(), "features/pi/adjustments/adapter");
		const out: Record<string, string> = {};
		for (const name of ADAPTER_FILES) {
			const path = join(dir, name);
			if (existsSync(path)) out[name] = readFileSync(path, "utf-8");
		}
		return out;
	}

	test("an identical checkout is in sync (no problems, no warnings)", () => {
		const checkout = aiBadgerCheckout(canonicalAdapter());
		const drift = aiBadgerDrift(checkout);
		expect(drift.problems).toEqual([]);
		expect(drift.warnings).toEqual([]);
	});

	test("a checkout with a different adapter is a warning, not a problem", () => {
		// Unmerged work in the checkout: the human decides whether it should ship.
		const checkout = aiBadgerCheckout({ ...canonicalAdapter(), "hook-bridge.ts": "// older copy\n" });
		const drift = aiBadgerDrift(checkout);
		expect(drift.problems).toEqual([]);
		expect(drift.warnings.join("\n")).toContain("hook-bridge.ts");
		expect(drift.warnings.join("\n")).toContain("--from-ai-badger");
	});

	test("a checkout missing a file the canonical copy has is a warning", () => {
		const files = canonicalAdapter();
		const checkout = aiBadgerCheckout(
			Object.fromEntries(Object.entries(files).filter(([n]) => n !== "index.ts")),
		);
		const drift = aiBadgerDrift(checkout);
		expect(drift.problems).toEqual([]);
		expect(drift.warnings.join("\n")).toContain("index.ts");
	});

	test("a checkout at a NEWER release than the copy mirrors is a problem", () => {
		// The shipping gap: ai-badger released a fix the shipping copy does not carry.
		const checkout = aiBadgerCheckout(canonicalAdapter());
		writeFileSync(join(checkout, "VERSION"), "9.9.9\n");
		const drift = aiBadgerDrift(
			checkout,
			join(rootDir(), "features/pi/adjustments/adapter"),
			"0.210.0",
		);
		expect(drift.problems.length).toBeGreaterThan(0);
		expect(drift.problems.join("\n")).toContain("release the shipping copy lacks");
	});

	test("no checkout is not drift — the check stays silent", () => {
		expect(aiBadgerDrift("/tmp/definitely-not-an-ai-badger-checkout")).toEqual({
			problems: [],
			warnings: [],
		});
	});
});
