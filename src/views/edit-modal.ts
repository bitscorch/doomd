import { App, Modal, Notice, TFile, moment, setIcon } from "obsidian";
import { TaskStore } from "../store";
import { TaskSuggest } from "../suggest";
import { Frontmatter, asString, asStringArray } from "../frontmatter";

const STATUSES = ["inbox", "next", "active", "waiting", "someday", "done", "cancelled", "event", "meeting"];
const PRIORITIES = ["low", "normal", "high", "urgent"];

export class EditTaskModal extends Modal {
	private file: TFile;
	private store: TaskStore;

	constructor(app: App, file: TFile, store: TaskStore) {
		super(app);
		this.file = file;
		this.store = store;
	}

	async onOpen() {
		const { contentEl } = this;
		contentEl.addClass("doomd-edit-modal");

		const cache = this.app.metadataCache.getFileCache(this.file);
		const fm: Frontmatter = cache?.frontmatter ?? {};

		// Title
		const h1 = cache?.headings?.find((h) => h.level === 1);
		const title = h1?.heading ?? asString(fm.title) ?? this.file.basename;
		contentEl.createEl("h3", { text: title });

		// Fields
		const fieldsEl = contentEl.createDiv({ cls: "doomd-edit-fields" });

		// Status
		this.addDropdownField(fieldsEl, "Status", STATUSES, asString(fm.status) ?? "inbox", (val) => {
			this.updateFrontmatter("status", val);
		});

		// Priority
		this.addDropdownField(fieldsEl, "Priority", PRIORITIES, asString(fm.priority) ?? "normal", (val) => {
			this.updateFrontmatter("priority", val);
		});

		// Start date + time
		const startVal = asString(fm.start) ?? "";
		const startDate = startVal ? moment(startVal).format("YYYY-MM-DD") : "";
		const startTime = startVal.includes("T") ? moment(startVal).format("HH:mm") : "";

		const startRow = fieldsEl.createDiv({ cls: "doomd-datetime-row" });
		startRow.createEl("span", { text: "Start", cls: "doomd-field-label" });
		const startDateInput = startRow.createEl("input", { type: "date" });
		startDateInput.value = startDate;
		const startTimeInput = startRow.createEl("input", { type: "time" });
		startTimeInput.value = startTime;

		const updateStart = () => {
			if (!startDateInput.value) {
				this.updateFrontmatter("start", null);
				return;
			}
			if (startTimeInput.value) {
				const [h, m] = startTimeInput.value.split(":").map(Number);
				const val = moment(startDateInput.value).hour(h ?? 0).minute(m ?? 0).format("YYYY-MM-DDTHH:mm:ssZ");
				this.updateFrontmatter("start", val);
			} else {
				this.updateFrontmatter("start", startDateInput.value);
			}
		};
		startDateInput.addEventListener("change", () => {
			endDateInput.min = startDateInput.value || "";
			updateStart();
		});
		startTimeInput.addEventListener("change", updateStart);

		// End date + time
		const endVal = asString(fm.end) ?? "";
		const endDate = endVal ? moment(endVal).format("YYYY-MM-DD") : "";
		const endTime = endVal.includes("T") ? moment(endVal).format("HH:mm") : "";

		const endRow = fieldsEl.createDiv({ cls: "doomd-datetime-row" });
		endRow.createEl("span", { text: "End", cls: "doomd-field-label" });
		const endDateInput = endRow.createEl("input", { type: "date" });
		endDateInput.value = endDate;
		endDateInput.min = startDate;
		const endTimeInput = endRow.createEl("input", { type: "time" });
		endTimeInput.value = endTime;

		const updateEnd = () => {
			const eDateVal = endDateInput.value || startDateInput.value;
			if (!eDateVal) {
				this.updateFrontmatter("end", null);
				return;
			}
			if (endTimeInput.value) {
				const [h, m] = endTimeInput.value.split(":").map(Number);
				const val = moment(eDateVal).hour(h ?? 0).minute(m ?? 0).format("YYYY-MM-DDTHH:mm:ssZ");
				this.updateFrontmatter("end", val);
			} else if (endDateInput.value) {
				// All-day multi-day: store end as date-only
				this.updateFrontmatter("end", endDateInput.value);
			} else {
				this.updateFrontmatter("end", null);
			}
		};
		endDateInput.addEventListener("change", updateEnd);
		endTimeInput.addEventListener("change", updateEnd);

		// Parent
		const parentField = fieldsEl.createDiv({ cls: "doomd-field" });
		parentField.createEl("span", { text: "Parent", cls: "doomd-field-label" });
		const parentInput = parentField.createEl("input", {
			type: "text",
			placeholder: "Search for parent task...",
		});
		parentInput.value = asString(fm.parent) ?? "";
		new TaskSuggest(this.app, parentInput, this.store, (val) => {
			this.updateFrontmatter("parent", val || null);
		});

		// Projects
		const projField = fieldsEl.createDiv({ cls: "doomd-field" });
		projField.createEl("span", { text: "Projects", cls: "doomd-field-label" });
		const projInput = projField.createEl("input", {
			type: "text",
			placeholder: '[[Project1]], [[Project2]]',
		});
		const projects = asStringArray(fm.projects);
		projInput.value = projects.join(", ");
		projInput.addEventListener("change", () => {
			const val = projInput.value
				.split(",")
				.map((s: string) => s.trim())
				.filter(Boolean);
			this.updateFrontmatter("projects", val.length > 0 ? val : []);
		});

		// Tags
		const tagsField = fieldsEl.createDiv({ cls: "doomd-field" });
		tagsField.createEl("span", { text: "Tags", cls: "doomd-field-label" });
		const tagsInput = tagsField.createEl("input", {
			type: "text",
			placeholder: "tag1, tag2",
		});
		const tags = asStringArray(fm.tags);
		tagsInput.value = tags.join(", ");
		tagsInput.addEventListener("change", () => {
			const val = tagsInput.value
				.split(",")
				.map((s: string) => s.trim())
				.filter(Boolean);
			this.updateFrontmatter("tags", val.length > 0 ? val : []);
		});

		// Body preview
		const bodyEl = contentEl.createDiv({ cls: "doomd-edit-body" });
		const content2 = await this.app.vault.cachedRead(this.file);
		const fmEnd = cache?.frontmatterPosition?.end?.line ?? 0;
		const bodyLines = content2.split("\n").slice(fmEnd + 1);
		// Skip the H1 line
		const bodyStart = bodyLines.findIndex((l) => !l.startsWith("# ") && l.trim() !== "");
		const bodyText = bodyLines.slice(Math.max(bodyStart, 0)).join("\n").trim();

		if (bodyText) {
			bodyEl.createDiv({ cls: "doomd-edit-body-label", text: "Body" });
			bodyEl.createDiv({ cls: "doomd-edit-body-text", text: bodyText });
		}

		// Button bar
		const buttonBar = contentEl.createDiv({ cls: "doomd-button-bar" });

		const deleteBtn = buttonBar.createEl("button", { cls: "mod-warning doomd-delete-btn" });
		const deleteIcon = deleteBtn.createSpan();
		setIcon(deleteIcon, "trash-2");
		deleteBtn.appendText(" Delete");
		deleteBtn.addEventListener("click", () => this.confirmDelete(title));

		const goToBtn = buttonBar.createEl("button", { cls: "mod-cta" });
		const goToIcon = goToBtn.createSpan();
		setIcon(goToIcon, "external-link");
		goToBtn.appendText(" Go to note");
		goToBtn.addEventListener("click", () => {
			this.close();
			void this.app.workspace.getLeaf("tab").openFile(this.file);
		});

		buttonBar.createEl("button", { text: "Done" }).addEventListener("click", () => this.close());
	}

	onClose() {
		this.contentEl.empty();
	}

	private confirmDelete(title: string): void {
		new ConfirmModal(
			this.app,
			"Delete task",
			`Delete "${title}"? This moves the note to trash.`,
			async () => {
				await this.app.fileManager.trashFile(this.file);
				this.store.removeTask(this.file.path);
				new Notice(`Task deleted: ${title}`);
				this.close();
			},
		).open();
	}

	private addDropdownField(
		container: HTMLElement,
		label: string,
		options: string[],
		current: string,
		onChange: (value: string) => void,
	) {
		const field = container.createDiv({ cls: "doomd-field" });
		field.createEl("span", { text: label, cls: "doomd-field-label" });
		const select = field.createEl("select");
		for (const opt of options) {
			select.createEl("option", { text: opt, value: opt });
		}
		select.value = current;
		select.addEventListener("change", () => onChange(select.value));
	}

	private updateFrontmatter(field: string, value: unknown): void {
		this.app.fileManager
			.processFrontMatter(this.file, (fm: Frontmatter) => {
				fm[field] = value;
			})
			.catch((err) => console.error("[doomd] Could not update frontmatter", err));
	}
}

class ConfirmModal extends Modal {
	private message: string;
	private onConfirm: () => void | Promise<void>;

	constructor(app: App, title: string, message: string, onConfirm: () => void | Promise<void>) {
		super(app);
		this.titleEl.setText(title);
		this.message = message;
		this.onConfirm = onConfirm;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.createEl("p", { text: this.message });

		const buttonBar = contentEl.createDiv({ cls: "doomd-button-bar" });
		buttonBar.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());

		const confirmBtn = buttonBar.createEl("button", { text: "Delete", cls: "mod-warning" });
		confirmBtn.addEventListener("click", () => {
			void Promise.resolve(this.onConfirm()).then(() => this.close());
		});
	}

	onClose() {
		this.contentEl.empty();
	}
}
