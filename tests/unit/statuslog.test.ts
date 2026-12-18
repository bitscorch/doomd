import { describe, it, expect } from "vitest";
import { StatusLog, parseLog, serializeEvent, isoLocal } from "../../src/statuslog";

// Local-time dates so the tests do not depend on the machine's timezone
const at = (day: number, h = 9, min = 0) => new Date(2026, 11, day, h, min, 0);

describe("StatusLog.observe", () => {
	it("logs a first sighting as 'seen' with no previous status", () => {
		const log = new StatusLog();
		const e = log.observe("task/a.md", "next", at(18));
		expect(e).toMatchObject({ path: "task/a.md", from: null, to: "next", kind: "seen" });
	});

	it("logs a change with the previous status", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "next", at(18));
		const e = log.observe("task/a.md", "active", at(18, 10));
		expect(e).toMatchObject({ from: "next", to: "active", kind: "change" });
	});

	it("logs nothing when the status is unchanged", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "next", at(18));
		expect(log.observe("task/a.md", "next", at(18, 11))).toBeNull();
		expect(log.getEvents()).toHaveLength(1);
	});

	it("stamps a local ISO time with offset", () => {
		const log = new StatusLog();
		const e = log.observe("task/a.md", "next", at(18, 7, 39))!;
		expect(e.t).toMatch(/^2026-12-18T07:39:00[+-]\d\d:\d\d$/);
		expect(new Date(e.t).getTime()).toBe(at(18, 7, 39).getTime());
	});
});

describe("StatusLog.forget and rename", () => {
	it("logs a delete and stops tracking the path", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "active", at(18));
		const e = log.forget("task/a.md", at(18, 12));
		expect(e).toMatchObject({ from: "active", to: null, kind: "delete" });
		expect(log.getStatus("task/a.md")).toBeUndefined();
		expect(log.forget("task/a.md")).toBeNull();
	});

	it("moves the status to the new path on rename", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "active", at(18));
		const e = log.rename("task/a.md", "task/b.md", at(18, 12));
		expect(e).toMatchObject({ path: "task/b.md", renamedFrom: "task/a.md", to: "active", kind: "rename" });
		expect(log.getStatus("task/a.md")).toBeUndefined();
		expect(log.getStatus("task/b.md")).toBe("active");
		expect(log.observe("task/b.md", "active", at(18, 13))).toBeNull();
	});
});

describe("StatusLog.reconcile", () => {
	it("logs edits made while closed, once", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "active", at(10));
		const current = new Map([["task/a.md", "done"], ["task/b.md", "inbox"]]);
		const present = new Set(current.keys());
		const out = log.reconcile(current, present, at(18));
		expect(out.map((e) => [e.path, e.from, e.to])).toEqual([
			["task/a.md", "active", "done"],
			["task/b.md", null, "inbox"],
		]);
		expect(log.reconcile(current, present, at(18, 1))).toEqual([]);
	});

	it("logs a task that no longer exists as deleted", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "active", at(10));
		const out = log.reconcile(new Map(), new Set(), at(18));
		expect(out).toMatchObject([{ path: "task/a.md", to: null, kind: "delete" }]);
	});

	it("does not log a deletion for a file that exists but is not indexed yet", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "active", at(10));
		const out = log.reconcile(new Map(), new Set(["task/a.md"]), at(18));
		expect(out).toEqual([]);
		expect(log.getStatus("task/a.md")).toBe("active");
	});
});

describe("serialization", () => {
	it("round-trips through JSONL and rebuilds state", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "next", at(17));
		log.observe("task/a.md", "active", at(18));
		const text = log.getEvents().map(serializeEvent).join("");
		const loaded = new StatusLog(parseLog(text));
		expect(loaded.getStatus("task/a.md")).toBe("active");
		expect(loaded.observe("task/a.md", "active")).toBeNull();
	});

	it("skips corrupt and blank lines", () => {
		const good = serializeEvent({ t: isoLocal(at(18)), path: "task/a.md", from: null, to: "next", kind: "seen" });
		const events = parseLog(`${good}\nnot json\n\n{"x":1}\n`);
		expect(events).toHaveLength(1);
	});

	it("sorts events from merged logs by time", () => {
		const e = (day: number, to: string) =>
			serializeEvent({ t: isoLocal(at(day)), path: "task/a.md", from: null, to, kind: "change" });
		const events = parseLog(e(18, "done") + e(17, "active"));
		expect(events.map((x) => x.to)).toEqual(["active", "done"]);
	});
});

describe("StatusLog.since", () => {
	it("returns tasks currently in the status with the time they entered it, newest first", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "next", at(10));
		log.observe("task/a.md", "done", at(12, 8));
		log.observe("task/b.md", "next", at(10));
		log.observe("task/b.md", "done", at(14, 9));
		const out = log.since("done");
		expect(out.map((x) => x.path)).toEqual(["task/b.md", "task/a.md"]);
		expect(new Date(out[0]!.t).getTime()).toBe(at(14, 9).getTime());
		expect(out.map((x) => x.approximate)).toEqual([false, false]);
	});

	it("uses the latest entry when a task left the status and came back", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "active", at(10));
		log.observe("task/a.md", "waiting", at(11));
		log.observe("task/a.md", "active", at(15, 7));
		const [only] = log.since("active");
		expect(new Date(only!.t).getTime()).toBe(at(15, 7).getTime());
		expect(only!.approximate).toBe(false);
	});

	it("excludes tasks that have moved on", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "active", at(10));
		log.observe("task/a.md", "done", at(11));
		expect(log.since("active")).toEqual([]);
	});

	it("marks tasks only ever seen in the status as approximate", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "active", at(18));
		expect(log.since("active")).toMatchObject([{ path: "task/a.md", approximate: true }]);
	});

	it("keeps the entry time across a rename", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "next", at(10));
		log.observe("task/a.md", "done", at(12, 8));
		log.rename("task/a.md", "task/z.md", at(16));
		const [only] = log.since("done");
		expect(only!.path).toBe("task/z.md");
		expect(new Date(only!.t).getTime()).toBe(at(12, 8).getTime());
	});

	it("drops deleted tasks", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "done", at(10));
		log.forget("task/a.md", at(11));
		expect(log.since("done")).toEqual([]);
	});

	it("ignores out-of-order events in a merged log", () => {
		const e = (day: number, from: string | null, to: string) =>
			serializeEvent({ t: isoLocal(at(day)), path: "task/a.md", from, to, kind: "change" });
		const log = new StatusLog(parseLog(e(15, "next", "done") + e(12, null, "next")));
		expect(new Date(log.since("done")[0]!.t).getTime()).toBe(at(15).getTime());
	});
});

describe("StatusLog.during", () => {
	const build = () => {
		const log = new StatusLog();
		log.observe("task/a.md", "next", at(10));
		log.observe("task/a.md", "active", at(12, 8));
		log.observe("task/a.md", "done", at(14, 8));
		log.observe("task/b.md", "next", at(10));
		log.observe("task/b.md", "active", at(13, 9));
		log.observe("task/b.md", "done", at(13, 17));
		return log;
	};

	it("includes a task that was already active when the day began", () => {
		expect(build().during("2026-12-13", "active")).toContain("task/a.md");
	});

	it("includes a task activated during the day", () => {
		expect(build().during("2026-12-12", "active")).toEqual(["task/a.md"]);
	});

	it("includes a task activated and finished on the same day", () => {
		expect(build().during("2026-12-13", "active")).toEqual(["task/a.md", "task/b.md"]);
	});

	it("includes a task on the day it finishes, since it was active until then", () => {
		expect(build().during("2026-12-14", "active")).toEqual(["task/a.md"]);
	});

	it("excludes a task the day after it finished", () => {
		expect(build().during("2026-12-15", "active")).toEqual([]);
	});

	it("excludes days before the task was active", () => {
		expect(build().during("2026-12-11", "active")).toEqual([]);
	});

	it("returns nothing for days before the log began", () => {
		expect(build().during("2026-12-01", "active")).toEqual([]);
	});

	it("does not count a task first seen as active on the day it was first seen as a change", () => {
		const log = new StatusLog();
		log.observe("task/c.md", "active", at(18, 8));
		// first sighting is a baseline, but it is still the earliest knowledge of that day
		expect(log.during("2026-12-18", "active")).toEqual(["task/c.md"]);
		expect(log.during("2026-12-17", "active")).toEqual([]);
	});

	it("follows a renamed task to its new path", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "active", at(12, 8));
		log.rename("task/a.md", "task/z.md", at(12, 9));
		expect(log.during("2026-12-12", "active")).toEqual(["task/z.md"]);
		expect(log.during("2026-12-13", "active")).toEqual(["task/z.md"]);
	});

	it("stops counting a deleted task from the next day", () => {
		const log = new StatusLog();
		log.observe("task/a.md", "active", at(12, 8));
		log.forget("task/a.md", at(13, 9));
		expect(log.during("2026-12-13", "active")).toEqual(["task/a.md"]);
		expect(log.during("2026-12-14", "active")).toEqual([]);
	});
});
