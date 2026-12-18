import { Notice, TFile, BasesView, QueryController, BasesEntry, moment } from "obsidian";
import { Calendar, EventApi, EventInput, EventDropArg } from "@fullcalendar/core";
import dayGridPlugin from "@fullcalendar/daygrid";
import timeGridPlugin from "@fullcalendar/timegrid";
import interactionPlugin, { EventResizeDoneArg } from "@fullcalendar/interaction";
import rrulePlugin from "@fullcalendar/rrule";
import DoomdPlugin from "../main";
import { sanitizeFilename, ensureFolder, CreateTaskModal, generateTaskContent, generateFilename } from "../create";
import { createDoomdAutocomplete } from "../autocomplete";
import { EditTaskModal } from "./edit-modal";
import { Frontmatter, asString, asStringArray, entryFrontmatter } from "../frontmatter";

/** A string stored in an event's extendedProps (FullCalendar types those as any) */
function eventProp(event: EventApi, key: string): string | null {
	const props = event.extendedProps as Record<string, unknown>;
	return asString(props[key]);
}

const STATUS_COLORS: Record<string, string> = {
	inbox: "var(--text-muted)",
	next: "var(--interactive-accent)",
	active: "var(--color-green)",
	waiting: "var(--color-yellow)",
	someday: "var(--color-purple)",
	done: "var(--text-faint)",
	cancelled: "var(--text-faint)",
	event: "var(--color-cyan)",
	meeting: "var(--color-orange)",
};

/**
 * Extract local HHMMSS from an ISO datetime like "2026-04-24T13:30:00+03:00".
 * Returns null if the input has no time component.
 */
function extractTime(iso: string): string | null {
	const m = iso.match(/T(\d{2}):(\d{2})(?::(\d{2}))?/);
	if (!m) return null;
	return `${m[1]}${m[2]}${m[3] ?? "00"}`;
}

/**
 * Convert stored recurrence format to rrule-compatible string.
 *
 * The anchor (start/due) carries the time-of-day; the recurrence string
 * carries the date-based pattern. We merge them so occurrences fire at the
 * right time of day rather than midnight.
 *
 * Stored recurrence "DTSTART:20260405;FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=5"
 *   + anchor "2026-04-05T09:00:00+03:00"
 *   → "DTSTART:20260405T090000\nRRULE:FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=5"
 *
 * Stored recurrence "FREQ=WEEKLY;BYDAY=MO"
 *   + anchor "2026-03-27T14:30:00+02:00"
 *   → "DTSTART:20260327T143000\nRRULE:FREQ=WEEKLY;BYDAY=MO"
 *
 * If the stored DTSTART already has a time (e.g. "20260405T140000Z"), it wins.
 */
export function toRRuleString(recurrence: string, fallbackStart: string): string {
	const dtMatch = recurrence.match(/^DTSTART:([^;]+);(.+)$/);
	const anchorTime = extractTime(fallbackStart);

	if (dtMatch && dtMatch[1] && dtMatch[2]) {
		let dtstart = dtMatch[1];
		if (!dtstart.includes("T") && anchorTime) {
			dtstart = `${dtstart}T${anchorTime}`;
		}
		return `DTSTART:${dtstart}\nRRULE:${dtMatch[2]}`;
	}

	let dtstart = fallbackStart.replace(/-/g, "").replace(/T.*/, "");
	if (anchorTime) {
		dtstart = `${dtstart}T${anchorTime}`;
	}
	return `DTSTART:${dtstart}\nRRULE:${recurrence}`;
}

export function computeDuration(start: string, end: string): string | undefined {
	const s = moment(start);
	const e = moment(end);
	if (!s.isValid() || !e.isValid()) return undefined;
	const diff = e.diff(s, "minutes");
	if (diff <= 0) return undefined;
	const hours = Math.floor(diff / 60);
	const minutes = diff % 60;
	return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export class CalendarView extends BasesView {
	type = "doomdCalendar";
	private plugin: DoomdPlugin;
	private containerEl: HTMLElement;
	private calendar: Calendar | null = null;
	/**
	 * Obsidian's pane container uses `contain: strict`, which makes `position: fixed`
	 * relative to the pane instead of the window. FullCalendar draws the dragged copy
	 * as fixed, so it would land offset by the pane's position. It is hosted under
	 * <body> instead, with the calendar's classes so it keeps the same styling.
	 */
	private mirrorHost: HTMLElement | null = null;

	/** Set of "YYYY-MM-DD:sourceFilePath" for materialized instances, used for dedup */
	private materializedDates = new Set<string>();

	constructor(controller: QueryController, containerEl: HTMLElement, plugin: DoomdPlugin) {
		super(controller);
		this.plugin = plugin;
		this.containerEl = containerEl;
	}

	onload() {
		this.render();
	}

	onunload() {
		this.calendar?.destroy();
		this.calendar = null;
		this.mirrorHost?.remove();
		this.mirrorHost = null;
	}

	onDataUpdated() {
		if (this.calendar) {
			this.calendar.removeAllEvents();
			this.materializedDates.clear();
			for (const event of this.buildEvents()) {
				this.calendar.addEvent(event);
			}
		} else {
			this.render();
		}
	}

	private render() {
		this.containerEl.empty();
		this.containerEl.addClass("doomd-calendar");

		const calendarEl = this.containerEl.createDiv({ cls: "doomd-calendar-container" });

		this.mirrorHost?.remove();
		this.mirrorHost = this.containerEl.ownerDocument.body.createDiv({ cls: "doomd-calendar doomd-mirror-host" });
		const mirrorParent = this.mirrorHost.createDiv({ cls: "fc" });

		this.calendar = new Calendar(calendarEl, {
			plugins: [dayGridPlugin, timeGridPlugin, interactionPlugin, rrulePlugin],
			fixedMirrorParent: mirrorParent,
			initialView: "dayGridMonth",
			headerToolbar: {
				left: "prev,next today",
				center: "title",
				right: "dayGridMonth,timeGridWeek,timeGridDay",
			},
			events: this.buildEvents(),
			editable: true,
			selectable: true,
			eventStartEditable: true,
			eventDurationEditable: true,
			height: "auto",
			nowIndicator: true,
			slotLabelFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
			eventTimeFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
			firstDay: 1,

			select: (info) => {
				if (info.jsEvent?.shiftKey) {
					void this.openDailyNote(moment(info.start));
					return;
				}
				const allDay = info.allDay;
				let initialStart: string | null = null;
				let initialEnd: string | null = null;

				if (allDay) {
					initialStart = moment(info.start).format("YYYY-MM-DD");
				} else {
					initialStart = moment(info.start).format("YYYY-MM-DDTHH:mm:ssZ");
					initialEnd = moment(info.end).format("YYYY-MM-DDTHH:mm:ssZ");
				}

				const extensions = createDoomdAutocomplete({ store: this.plugin.store });
				new CreateTaskModal(
					this.app,
					extensions,
					this.plugin.store,
					this.plugin.settings.afterCreateAction,
					async (action) => {
						this.plugin.settings.afterCreateAction = action;
						await this.plugin.saveSettings();
					},
					async (data, action) => {
						await ensureFolder(this.app, this.plugin.settings.tasksFolder);
						const filename = generateFilename(data.raw);
						const path = `${this.plugin.settings.tasksFolder}/${filename}`;
						const content = generateTaskContent(data);
						const file = await this.app.vault.create(path, content);
						new Notice(`Task created: ${data.parsed.title}`);
						if (action === "save-tab") {
							await this.app.workspace.getLeaf("tab").openFile(file);
						} else if (action === "save-here") {
							await this.app.workspace.getLeaf(false).openFile(file);
						}
					},
					initialStart,
					initialEnd,
				).open();
			},

			eventClick: (info) => {
				if (info.event.extendedProps.recurring) {
					void this.handleRecurringClick(info.event);
				} else {
					const filePath = eventProp(info.event, "filePath");
					const file = filePath ? this.app.vault.getAbstractFileByPath(filePath) : null;
					if (file instanceof TFile) {
						new EditTaskModal(this.app, file, this.plugin.store).open();
					}
				}
			},

			eventDrop: (info: EventDropArg) => {
				if (info.event.extendedProps.recurring) {
					info.revert();
					return;
				}
				const filePath = eventProp(info.event, "filePath");
				if (filePath) void this.handleEventMove(filePath, info.event);
			},

			eventResize: (info: EventResizeDoneArg) => {
				if (info.event.extendedProps.recurring) {
					info.revert();
					return;
				}
				const filePath = eventProp(info.event, "filePath");
				if (filePath) void this.handleEventMove(filePath, info.event);
			},

			eventDidMount: (info) => {
				if (!info.event.extendedProps.recurring) return;
				const eventDate = moment(info.event.start).format("YYYY-MM-DD");
				const key = `${eventDate}:${eventProp(info.event, "sourceFilePath")}`;
				if (this.materializedDates.has(key)) {
					info.el.hide();
				}
			},
		});

		this.calendar.render();
	}

	private buildEvents(): EventInput[] {
		const entries = this.data?.data ?? [];
		const events: EventInput[] = [];

		// First pass: collect materialized dates for dedup
		this.materializedDates.clear();
		for (const entry of entries) {
			const fm = entryFrontmatter(entry);
			if (asString(fm.recurrence)) continue; // Skip templates in this pass
			const start = asString(fm.start) ?? asString(fm.due);
			if (!start) continue;
			// If this task was spawned from a recurring template, track its date
			const source = asString(fm.recurrence_source);
			if (source) {
				const dateKey = moment(start).format("YYYY-MM-DD");
				this.materializedDates.add(`${dateKey}:${source}`);
			}
		}

		// Second pass: build events
		for (const entry of entries) {
			const fm = entryFrontmatter(entry);
			const title = this.getTitle(entry, fm);
			const status = asString(fm.status) ?? "inbox";
			const color = STATUS_COLORS[status] ?? STATUS_COLORS.inbox;
			const recurrence = asString(fm.recurrence);
			const startStr = asString(fm.start);
			const endStr = asString(fm.end);

			if (recurrence) {
				// Recurring template → virtual occurrences via rrule
				const anchorField = asString(fm.recurrence_anchor) ?? "start";
				const anchor = asString(fm[anchorField]) ?? startStr ?? asString(fm.due);
				if (!anchor) continue;

				const isAllDay = !anchor.includes("T");

				const event: EventInput = {
					title: `↻ ${title}`,
					rrule: toRRuleString(recurrence, anchor),
					allDay: isAllDay,
					color,
					editable: false,
					extendedProps: {
						recurring: true,
						sourceFilePath: entry.file.path,
						sourceTitle: title,
					},
				};

				if (endStr && startStr) {
					const dur = computeDuration(startStr, endStr);
					if (dur) event.duration = dur;
				}

				events.push(event);
			} else {
				// Regular task
				const start = startStr ?? asString(fm.due);
				if (!start) continue;

				const isAllDay = !start.includes("T");
				const event: EventInput = {
					title,
					start,
					allDay: isAllDay,
					color,
					extendedProps: { filePath: entry.file.path },
				};

				if (endStr) {
					// FullCalendar treats all-day end as exclusive; stored end is inclusive
					if (isAllDay && !endStr.includes("T")) {
						event.end = moment(endStr).add(1, "day").format("YYYY-MM-DD");
					} else {
						event.end = endStr;
					}
				}

				events.push(event);
			}
		}

		return events;
	}

	private getTitle(entry: BasesEntry, fm: Frontmatter): string {
		const cache = this.app.metadataCache.getFileCache(entry.file);
		const h1 = cache?.headings?.find((h) => h.level === 1);
		if (h1) return h1.heading;
		const fmTitle = asString(fm.title);
		if (fmTitle) return fmTitle;
		return entry.file.basename;
	}

	private async handleRecurringClick(event: EventApi): Promise<void> {
		const sourceFilePath = eventProp(event, "sourceFilePath");
		const sourceTitle = eventProp(event, "sourceTitle");
		if (!sourceFilePath || !sourceTitle || !event.start) return;
		const clickedDate = moment(event.start);
		const dateStr = clickedDate.format("YYYY-MM-DD");

		// Check if the source template itself is on this date
		const sourceFile = this.app.vault.getAbstractFileByPath(sourceFilePath);
		if (!(sourceFile instanceof TFile)) return;

		const sourceCache = this.app.metadataCache.getFileCache(sourceFile);
		const sourceFmCheck: Frontmatter = sourceCache?.frontmatter ?? {};
		const sourceAnchor = asString(sourceFmCheck.recurrence_anchor) ?? "start";
		const sourceDate =
			asString(sourceFmCheck[sourceAnchor]) ?? asString(sourceFmCheck.start) ?? asString(sourceFmCheck.due);
		if (sourceDate && moment(sourceDate).format("YYYY-MM-DD") === dateStr) {
			new EditTaskModal(this.app, sourceFile, this.plugin.store).open();
			return;
		}

		// Check if a materialized file already exists for this date
		const existing = this.findMaterializedFile(sourceFilePath, dateStr);
		if (existing) {
			new EditTaskModal(this.app, existing, this.plugin.store).open();
			return;
		}

		// Materialize: read template and create a new task file
		const sourceFm = sourceFmCheck;
		const sourceContent = await this.app.vault.read(sourceFile);

		// Extract body (everything after frontmatter)
		const fmEnd = sourceCache?.frontmatterPosition?.end?.line ?? 0;
		const lines = sourceContent.split("\n");
		const body = lines.slice(fmEnd + 1).join("\n").trim();

		// Build new task content
		const now = moment().format("YYYY-MM-DDTHH:mm:ssZ");
		const newLines = ["---"];
		newLines.push(`status: ${asString(sourceFm.status) ?? "inbox"}`);
		newLines.push(`priority: ${asString(sourceFm.priority) ?? "normal"}`);

		// Projects
		const projects = asStringArray(sourceFm.projects);
		if (projects.length > 0) {
			newLines.push("projects:");
			for (const p of projects) {
				newLines.push(`  - "${p}"`);
			}
		} else {
			newLines.push("projects: []");
		}

		// Date — use the clicked occurrence date, preserving time-of-day from the template
		const anchorField = asString(sourceFm.recurrence_anchor) ?? "start";
		const templateStart = asString(sourceFm.start);
		const templateEnd = asString(sourceFm.end);
		const startTimeMatch = templateStart ? templateStart.match(/T\d{2}:\d{2}[^\s]*/) : null;
		const endTimeMatch = templateEnd ? templateEnd.match(/T\d{2}:\d{2}[^\s]*/) : null;
		const startValue = startTimeMatch ? `${dateStr}${startTimeMatch[0]}` : dateStr;
		const endValue = endTimeMatch ? `${dateStr}${endTimeMatch[0]}` : "";

		if (anchorField === "scheduled") {
			newLines.push(`scheduled: ${dateStr}`);
			newLines.push(`start:`);
		} else {
			newLines.push(`start: ${startValue}`);
		}
		newLines.push(`end:${endValue ? ` ${endValue}` : ""}`);

		// No recurrence on the instance
		newLines.push(`recurrence:`);
		// Track which template spawned this
		newLines.push(`recurrence_source: ${sourceFilePath}`);

		// Tags
		const tags = asStringArray(sourceFm.tags);
		if (tags.length > 0) {
			newLines.push("tags:");
			for (const t of tags) {
				newLines.push(`  - ${t}`);
			}
		} else {
			newLines.push("tags: []");
		}

		newLines.push(`dateCreated: ${now}`);
		newLines.push(`dateModified: ${now}`);
		newLines.push("---");
		newLines.push("");

		if (body) {
			newLines.push(body);
		} else {
			newLines.push(`# ${sourceTitle}`);
			newLines.push("");
		}

		const filename = `${dateStr}-000000 - ${sanitizeFilename(sourceTitle)}.md`;
		const folder = this.plugin.settings.tasksFolder;
		await ensureFolder(this.app, folder);
		const path = `${folder}/${filename}`;

		const file = await this.app.vault.create(path, newLines.join("\n"));
		new Notice(`Created task: ${sourceTitle} (${dateStr})`);
		new EditTaskModal(this.app, file, this.plugin.store).open();
	}

	private findMaterializedFile(sourceFilePath: string, dateStr: string): TFile | null {
		const entries = this.data?.data ?? [];
		for (const entry of entries) {
			const fm = entryFrontmatter(entry);
			if (fm.recurrence_source !== sourceFilePath) continue;
			const start = asString(fm.start) ?? asString(fm.scheduled) ?? asString(fm.due);
			if (start && moment(start).format("YYYY-MM-DD") === dateStr) {
				return entry.file;
			}
		}
		return null;
	}

	private getDailyNotesConfig(): { folder: string; format: string } {
		// Internal API, not in the public typings
		const internal = (this.app as unknown as {
			internalPlugins?: {
				getPluginById?: (id: string) => { instance?: { options?: { folder?: string; format?: string } } } | undefined;
			};
		}).internalPlugins;
		const options = internal?.getPluginById?.("daily-notes")?.instance?.options ?? {};
		return {
			folder: options.folder || "",
			format: options.format || "YYYY-MM-DD",
		};
	}

	private async openDailyNote(date: ReturnType<typeof moment>): Promise<void> {
		const { folder, format } = this.getDailyNotesConfig();
		const filename = date.format(format);
		const path = folder ? `${folder}/${filename}.md` : `${filename}.md`;

		let file = this.app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) {
			await this.app.workspace.getLeaf("tab").openFile(file);
		} else {
			// Ensure parent directories exist
			const parts = path.split("/");
			parts.pop();
			if (parts.length > 0) {
				const dir = parts.join("/");
				if (!this.app.vault.getAbstractFileByPath(dir)) {
					await this.app.vault.createFolder(dir);
				}
			}
			const created = await this.app.vault.create(path, "");
			if (created instanceof TFile) {
				await this.app.workspace.getLeaf("tab").openFile(created);
			}
		}
	}

	private async handleEventMove(filePath: string, event: EventApi): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(filePath);
		if (!(file instanceof TFile)) return;

		const newStart = event.start;
		const newEnd = event.end;
		const allDay = event.allDay;

		await this.app.fileManager.processFrontMatter(file, (fm: Frontmatter) => {
			if (newStart) {
				fm.start = allDay
					? moment(newStart).format("YYYY-MM-DD")
					: moment(newStart).format("YYYY-MM-DDTHH:mm");
			}
			if (newEnd) {
				fm.end = allDay
					? moment(newEnd).subtract(1, "day").format("YYYY-MM-DD")
					: moment(newEnd).format("YYYY-MM-DDTHH:mm");
			}
		});
	}
}
