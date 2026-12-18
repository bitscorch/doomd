import { test, expect } from "@playwright/test";
import { launchObsidian, killAndWait, ObsidianApp } from "./obsidian";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VAULT = path.resolve(__dirname, "../../e2e-vault");
const TASK = path.join(VAULT, "task", "2026-12-18-000000 - Drag me.md");

let app: ObsidianApp;
const today = new Date().toLocaleDateString("sv-SE");

test.beforeAll(async () => {
	// forget tabs left open by earlier runs, so there is exactly one calendar
	fs.rmSync(path.join(VAULT, ".obsidian/workspace.json"), { force: true });
	fs.mkdirSync(path.join(VAULT, "views"), { recursive: true });
	fs.writeFileSync(
		path.join(VAULT, "views/cal.base"),
		`filters:\n  and:\n    - file.folder == "task"\nviews:\n  - type: doomdCalendar\n    name: Calendar\n`,
	);
	fs.writeFileSync(
		TASK,
		`---\nstatus: next\npriority: normal\nprojects: []\nstart: ${today}\nend:\nrecurrence:\ntags: []\n---\n\n# Drag me\n`,
	);
	app = await launchObsidian();
});

test.afterAll(async () => {
	if (app?.browser) await app.browser.close().catch(() => {});
	if (app?.process) await killAndWait(app.process);
	fs.rmSync(path.join(VAULT, "views"), { recursive: true, force: true });
	for (const f of fs.readdirSync(path.join(VAULT, "task"))) fs.unlinkSync(path.join(VAULT, "task", f));
});

test("dragging an event in month view keeps it under the pointer and moves the task", async () => {
	const { page } = app;
	await page.evaluate(async () => {
		const a = (window as any).app;
		await a.workspace.getLeaf("tab").openFile(a.vault.getAbstractFileByPath("views/cal.base"));
	});

	const event = page.locator(".doomd-calendar .fc-event:visible").first();
	await event.waitFor({ timeout: 15000 });
	await event.scrollIntoViewIfNeeded();
	await page.waitForTimeout(300);
	const box = (await event.boundingBox())!;

	// Grab the event, then move one week up and a few days across
	const grab = { x: box.x + 20, y: box.y + box.height / 2 };
	const to = { x: grab.x + 160, y: grab.y - 90 };
	await page.mouse.move(grab.x, grab.y);
	await page.mouse.down();
	await page.mouse.move(grab.x + 5, grab.y + 5, { steps: 3 });
	await page.mouse.move(to.x, to.y, { steps: 12 });
	await page.waitForTimeout(300);

	// Obsidian's pane uses `contain: strict`, which used to shift the dragged copy
	// by the pane's position (about 344px right and 40px down)
	const mirror = await page.evaluate(() => {
		const el = document.querySelector(".fc-event-mirror, .fc-event-dragging");
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: r.x, y: r.y };
	});
	expect(mirror).not.toBeNull();
	expect(Math.abs(mirror!.x - (box.x + 160))).toBeLessThan(3);
	expect(Math.abs(mirror!.y - (box.y - 90))).toBeLessThan(3);

	await page.mouse.up();

	// Dropping still updates the task's start date
	await expect
		.poll(() => /^start: (.+)$/m.exec(fs.readFileSync(TASK, "utf8"))?.[1], { timeout: 8000 })
		.not.toBe(today);
});
