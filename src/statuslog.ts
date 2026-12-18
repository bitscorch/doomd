/**
 * Append-only history of task status changes.
 *
 * The log is the single source of truth: the last known status per task is
 * rebuilt by replaying it, so there is no separate state to keep in sync.
 * Changes are detected by observing files, so it does not matter how a task
 * was edited (kanban, daily note, by hand, another editor).
 */

export type StatusEventKind = "seen" | "change" | "delete" | "rename";

export interface StatusEvent {
	/** Local ISO timestamp with offset, e.g. 2026-12-18T07:39:38+02:00 */
	t: string;
	/** Task path (the new path for a rename) */
	path: string;
	from: string | null;
	/** null when the task file was deleted */
	to: string | null;
	kind: StatusEventKind;
	/** Previous path, only for kind "rename" */
	renamedFrom?: string;
}

export interface StatusSince {
	path: string;
	/** When the task entered its current status (local ISO with offset) */
	t: string;
	/**
	 * True when the log only knows when the task was first seen in this status,
	 * not when it really entered it (tasks that existed before logging began).
	 */
	approximate: boolean;
}

export function isoLocal(d: Date): string {
	const p = (n: number) => String(n).padStart(2, "0");
	const off = -d.getTimezoneOffset();
	const sign = off >= 0 ? "+" : "-";
	const a = Math.abs(off);
	return (
		`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
		`T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
		`${sign}${p(Math.floor(a / 60))}:${p(a % 60)}`
	);
}

export function serializeEvent(e: StatusEvent): string {
	return JSON.stringify(e) + "\n";
}

/** Parse JSONL, skipping blank or malformed lines. Result is sorted by time (stable). */
export function parseLog(text: string): StatusEvent[] {
	const events: StatusEvent[] = [];
	for (const line of text.split("\n")) {
		const s = line.trim();
		if (!s) continue;
		try {
			const e = JSON.parse(s) as StatusEvent;
			if (typeof e.t === "string" && typeof e.path === "string" && !Number.isNaN(new Date(e.t).getTime())) {
				events.push(e);
			}
		} catch {
			// ignore a corrupt line rather than losing the whole log
		}
	}
	return events
		.map((e, i) => ({ e, i }))
		.sort((a, b) => new Date(a.e.t).getTime() - new Date(b.e.t).getTime() || a.i - b.i)
		.map((x) => x.e);
}

export class StatusLog {
	private events: StatusEvent[];
	/** Last known status per path, rebuilt from the log */
	private state = new Map<string, string>();

	constructor(events: StatusEvent[] = []) {
		for (const e of events) this.apply(e, this.state);
		this.events = [...events];
	}

	getEvents(): readonly StatusEvent[] {
		return this.events;
	}

	getStatus(path: string): string | undefined {
		return this.state.get(path);
	}

	private apply(e: StatusEvent, state: Map<string, string>): void {
		if (e.kind === "rename" && e.renamedFrom) state.delete(e.renamedFrom);
		if (e.to === null) state.delete(e.path);
		else state.set(e.path, e.to);
	}

	private record(e: StatusEvent): StatusEvent {
		this.apply(e, this.state);
		this.events.push(e);
		return e;
	}

	/** Report a task's current status. Returns the event if something changed. */
	observe(path: string, status: string, now: Date = new Date()): StatusEvent | null {
		const prev = this.state.get(path);
		if (prev === status) return null;
		return this.record({
			t: isoLocal(now),
			path,
			from: prev ?? null,
			to: status,
			kind: prev === undefined ? "seen" : "change",
		});
	}

	forget(path: string, now: Date = new Date()): StatusEvent | null {
		const prev = this.state.get(path);
		if (prev === undefined) return null;
		return this.record({ t: isoLocal(now), path, from: prev, to: null, kind: "delete" });
	}

	rename(oldPath: string, newPath: string, now: Date = new Date()): StatusEvent | null {
		const prev = this.state.get(oldPath);
		if (prev === undefined || oldPath === newPath) return null;
		return this.record({
			t: isoLocal(now),
			path: newPath,
			from: prev,
			to: prev,
			kind: "rename",
			renamedFrom: oldPath,
		});
	}

	/**
	 * Diff the log against the files as they are now (used on startup, to catch
	 * edits made while Obsidian was closed).
	 * @param statuses status of every task whose metadata is available
	 * @param present   every task path that exists, including ones without metadata yet,
	 *                  so a task that is merely not indexed yet is not logged as deleted
	 */
	reconcile(statuses: Map<string, string>, present: Set<string>, now: Date = new Date()): StatusEvent[] {
		const out: StatusEvent[] = [];
		for (const [path, status] of statuses) {
			const e = this.observe(path, status, now);
			if (e) out.push(e);
		}
		for (const path of [...this.state.keys()]) {
			if (!present.has(path)) {
				const e = this.forget(path, now);
				if (e) out.push(e);
			}
		}
		return out;
	}

	/** Events sorted by time (stable), so a merged or hand-edited log cannot break a replay */
	private ordered(): { e: StatusEvent; ts: number }[] {
		return this.events
			.map((e, i) => ({ e, i, ts: new Date(e.t).getTime() }))
			.sort((x, y) => x.ts - y.ts || x.i - y.i);
	}

	/**
	 * Tasks currently in `status`, with the time each one entered it (its latest
	 * change into that status), newest first. A rename keeps the original time.
	 */
	since(status: string): StatusSince[] {
		const state = new Map<string, string>();
		const entered = new Map<string, { t: string; approximate: boolean }>();
		for (const { e } of this.ordered()) {
			if (e.kind === "rename" && e.renamedFrom) {
				const moved = entered.get(e.renamedFrom);
				entered.delete(e.renamedFrom);
				state.delete(e.renamedFrom);
				if (moved) entered.set(e.path, moved);
				if (e.to !== null) state.set(e.path, e.to);
			} else if (e.to === null) {
				state.delete(e.path);
				entered.delete(e.path);
			} else {
				state.set(e.path, e.to);
				entered.set(e.path, { t: e.t, approximate: e.kind === "seen" });
			}
		}
		const out: StatusSince[] = [];
		for (const [path, st] of state) {
			const when = entered.get(path);
			if (st === status && when) out.push({ path, ...when });
		}
		return out.sort((a, b) => new Date(b.t).getTime() - new Date(a.t).getTime() || a.path.localeCompare(b.path));
	}

	/**
	 * Paths that had `status` at any moment during the local day `day` (YYYY-MM-DD):
	 * either already in that status when the day began, or moved into it during the day.
	 * Days before the first logged event are unknown and return an empty list.
	 */
	during(day: string, status: string): string[] {
		const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
		const start = new Date(y, m - 1, d).getTime();
		const end = new Date(y, m - 1, d + 1).getTime();
		if (this.events.length === 0) return [];

		const state = new Map<string, string>();
		const hit = new Set<string>();
		let snapped = false;
		const snapshot = () => {
			for (const [p, s] of state) if (s === status) hit.add(p);
			snapped = true;
		};

		for (const { e, ts } of this.ordered()) {
			if (!snapped && ts >= start) {
				// State before the day began: tasks already in `status` count.
				snapshot();
			}
			if (ts >= end) break;
			this.apply(e, state);
			if (e.kind === "rename" && e.renamedFrom && hit.delete(e.renamedFrom)) hit.add(e.path);
			if (ts >= start && e.to === status) hit.add(e.path);
		}
		if (!snapped) snapshot();
		return [...hit].sort();
	}
}
