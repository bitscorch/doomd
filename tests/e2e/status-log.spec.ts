import { test, expect } from "@playwright/test";
import { launchObsidian, killAndWait, ObsidianApp } from "./obsidian";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VAULT = path.resolve(__dirname, "../../e2e-vault");
const TASK_DIR = path.join(VAULT, "task");
const LOG = path.join(VAULT, ".doomd", "status-log.jsonl");

const taskFile = (status: string) =>
	`---\nstatus: ${status}\npriority: normal\nprojects: []\ndateCreated: 2026-12-18T08:00:00+02:00\ndateModified: 2026-12-18T08:00:00+02:00\n---\n\n# E2E task\n`;

const readLog = () =>
	fs.existsSync(LOG)
		? fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
		: [];

const waitFor = async (cond: () => boolean, ms = 8000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (cond()) return;
		await new Promise((r) => setTimeout(r, 200));
	}
	throw new Error("timed out waiting for the status log");
};

test.describe.configure({ mode: "serial" });

let app: ObsidianApp;

test.beforeAll(async () => {
	fs.rmSync(path.join(VAULT, ".doomd"), { recursive: true, force: true });
	for (const f of fs.readdirSync(TASK_DIR)) fs.unlinkSync(path.join(TASK_DIR, f));
	app = await launchObsidian();
});

test.afterAll(async () => {
	app?.browser && (await app.browser.close().catch(() => {}));
	if (app?.process) await killAndWait(app.process);
	for (const f of fs.readdirSync(TASK_DIR)) fs.unlinkSync(path.join(TASK_DIR, f));
});

test("logs status changes made by editing files directly", async () => {
	const file = path.join(TASK_DIR, "2026-12-18-080000 - E2E task.md");

	fs.writeFileSync(file, taskFile("next"));
	await waitFor(() => readLog().length >= 1);
	expect(readLog()[0]).toMatchObject({ from: null, to: "next", kind: "seen" });

	fs.writeFileSync(file, taskFile("active"));
	await waitFor(() => readLog().length >= 2);
	expect(readLog()[1]).toMatchObject({ from: "next", to: "active", kind: "change" });

	// Saving without a status change must not add a line
	fs.writeFileSync(file, taskFile("active") + "\nmore text\n");
	await new Promise((r) => setTimeout(r, 1500));
	expect(readLog()).toHaveLength(2);
});

test("exposes the history through the plugin api", async () => {
	const today = new Date().toLocaleDateString("sv-SE");
	const paths = await app.page.evaluate(
		(day) => (window as any).app.plugins.plugins.doomd.api.statusDuring(day, "active"),
		today,
	);
	expect(paths).toEqual(["task/2026-12-18-080000 - E2E task.md"]);

	const since = await app.page.evaluate(
		() => (window as any).app.plugins.plugins.doomd.api.statusSince("active"),
	);
	expect(since).toMatchObject([{ path: "task/2026-12-18-080000 - E2E task.md", approximate: false }]);
	expect(new Date(since[0].t).toLocaleDateString("sv-SE")).toBe(today);
});

test("an external rename is logged as delete + seen (Obsidian does not report it as a rename)", async () => {
	const from = path.join(TASK_DIR, "2026-12-18-080000 - E2E task.md");
	const to = path.join(TASK_DIR, "2026-12-18-080000 - E2E moved.md");
	fs.renameSync(from, to);
	await waitFor(() => readLog().some((e) => e.kind === "delete"));
	await waitFor(() => readLog().some((e) => e.path.includes("E2E moved")));
	expect(readLog().find((e) => e.kind === "delete")).toMatchObject({ from: "active", to: null });
	expect(readLog().find((e) => e.path.includes("E2E moved"))).toMatchObject({ from: null, to: "active", kind: "seen" });
});

test("a rename inside Obsidian keeps the task's identity", async () => {
	const oldPath = "task/2026-12-18-080000 - E2E moved.md";
	const newPath = "task/2026-12-18-080000 - E2E renamed.md";
	await app.page.evaluate(
		async ([o, n]) => {
			const a = (window as any).app;
			await a.fileManager.renameFile(a.vault.getAbstractFileByPath(o), n);
		},
		[oldPath, newPath],
	);
	await waitFor(() => readLog().some((e) => e.kind === "rename"));
	expect(readLog().at(-1)).toMatchObject({ kind: "rename", path: newPath, renamedFrom: oldPath, to: "active" });
	// no extra "seen" line for the new name
	expect(readLog().filter((e) => e.path === newPath)).toHaveLength(1);
});

test("logs a deleted task", async () => {
	fs.unlinkSync(path.join(TASK_DIR, "2026-12-18-080000 - E2E renamed.md"));
	await waitFor(() => readLog().at(-1)?.kind === "delete" && readLog().at(-1)?.path.includes("E2E renamed"));
	expect(readLog().at(-1)).toMatchObject({ from: "active", to: null });
});

test("catches edits made while Obsidian was closed", async () => {
	const file = path.join(TASK_DIR, "2026-12-18-090000 - Offline task.md");
	fs.writeFileSync(file, taskFile("next"));
	await waitFor(() => readLog().some((e) => e.path.includes("Offline task")));

	await app.browser?.close().catch(() => {});
	if (app.process) await killAndWait(app.process);

	fs.writeFileSync(file, taskFile("done"));
	const before = readLog().length;

	app = await launchObsidian();
	await waitFor(() => readLog().length > before, 15000);
	expect(readLog().at(-1)).toMatchObject({ from: "next", to: "done", kind: "change" });
	// And starting up again with nothing new must not duplicate anything
	expect(readLog().filter((e) => e.path.includes("Offline task"))).toHaveLength(2);
});
