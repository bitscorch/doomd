import { Notice, Plugin, TFile, TFolder } from "obsidian";
import { DEFAULT_SETTINGS, DoomdSettings, DoomdSettingTab } from "./settings";
import { TaskStore } from "./store";
import { CreateTaskModal, generateTaskContent, generateFilename, ensureFolder } from "./create";
import { createDoomdAutocomplete } from "./autocomplete";
import { registerDoomdViews } from "./views/register";
import { StatusEvent, StatusLog, StatusSince, parseLog, serializeEvent } from "./statuslog";

export default class DoomdPlugin extends Plugin {
	settings: DoomdSettings;
	store: TaskStore;
	statusLog: StatusLog = new StatusLog();
	private writeQueue: Promise<void> = Promise.resolve();
	private reconciledOnResolve = false;

	/** For other plugins and Dataview: `app.plugins.plugins.doomd.api` */
	api = {
		/** Task paths that had `status` (default "active") at any moment of the local day YYYY-MM-DD */
		statusDuring: (day: string, status = "active"): string[] => this.statusLog.during(day, status),
		/** Tasks currently in `status` with the time they entered it, newest first */
		statusSince: (status: string): StatusSince[] => this.statusLog.since(status),
		/** Raw log events, oldest first */
		statusEvents: (): readonly StatusEvent[] => this.statusLog.getEvents(),
	};

	async onload() {
		await this.loadSettings();
		this.store = new TaskStore(this.app, this.settings.tasksFolder);
		await this.loadStatusLog();

		// Register Bases views
		registerDoomdViews(this);

		// Load tasks when layout is ready
		this.app.workspace.onLayoutReady(() => {
			this.store.loadAll();
			console.log(`[doomd] Loaded ${this.store.getAll().length} tasks`);
			this.reconcileStatusLog();
		});

		// Metadata is fully available after the first "resolved": catch edits made while closed
		this.registerEvent(
			this.app.metadataCache.on("resolved", () => {
				if (this.reconciledOnResolve) return;
				this.reconciledOnResolve = true;
				this.reconcileStatusLog();
			})
		);

		// Log status changes however the file was edited (kanban, daily note, by hand)
		this.registerEvent(
			this.app.metadataCache.on("changed", (file) => {
				if (this.isTaskFile(file)) this.trackStatus(file);
			})
		);

		// Watch for file changes in tasks folder
		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (file instanceof TFile && file.path.startsWith(this.settings.tasksFolder)) {
					this.store.indexTask(file);
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("create", (file) => {
				if (file instanceof TFile && file.path.startsWith(this.settings.tasksFolder)) {
					// Small delay to let metadata cache populate
					setTimeout(() => {
						if (file instanceof TFile) this.store.indexTask(file);
					}, 200);
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				if (file instanceof TFile && file.path.startsWith(this.settings.tasksFolder)) {
					this.store.removeTask(file.path);
					this.appendEvents([this.statusLog.forget(file.path)]);
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				if (oldPath.startsWith(this.settings.tasksFolder)) {
					this.store.removeTask(oldPath);
				}
				const wasTask = oldPath.startsWith(this.settings.tasksFolder + "/");
				const isTask = file instanceof TFile && this.isTaskFile(file);
				if (file instanceof TFile && file.path.startsWith(this.settings.tasksFolder)) {
					this.store.indexTask(file);
				}
				if (wasTask && isTask) this.appendEvents([this.statusLog.rename(oldPath, file.path)]);
				else if (wasTask) this.appendEvents([this.statusLog.forget(oldPath)]);
				else if (isTask) this.trackStatus(file as TFile);
			})
		);

		// Command: create task
		this.addCommand({
			id: "create-task",
			name: "Create task",
			callback: () => {
				const extensions = createDoomdAutocomplete({
					store: this.store,
				});
				new CreateTaskModal(
				this.app,
				extensions,
				this.store,
				this.settings.afterCreateAction,
				async (action) => {
					this.settings.afterCreateAction = action;
					await this.saveSettings();
				},
				async (data, action) => {
					await ensureFolder(this.app, this.settings.tasksFolder);
					const filename = generateFilename(data.raw);
					const path = `${this.settings.tasksFolder}/${filename}`;
					const content = generateTaskContent(data, this.settings.taskDefaults);
					const file = await this.app.vault.create(path, content);
					new Notice(`Task created: ${data.parsed.title}`);
					if (action === "save-tab") {
						await this.app.workspace.getLeaf("tab").openFile(file);
					} else if (action === "save-here") {
						await this.app.workspace.getLeaf(false).openFile(file);
					}
				},
			).open();
			},
		});

		// Command: list all tasks (debug)
		this.addCommand({
			id: "list-tasks",
			name: "List all tasks",
			callback: () => {
				const tasks = this.store.getAll();
				if (tasks.length === 0) {
					new Notice("No tasks found");
					return;
				}
				const summary = tasks
					.map((t) => `[${t.status}] ${t.title}`)
					.join("\n");
				console.log(`[doomd] Tasks:\n${summary}`);
				new Notice(`Found ${tasks.length} tasks. Check console for details.`);
			},
		});

		// Settings tab
		this.addSettingTab(new DoomdSettingTab(this.app, this));
	}

	onunload() {}

	private isTaskFile(file: unknown): file is TFile {
		return (
			file instanceof TFile &&
			file.extension === "md" &&
			file.path.startsWith(this.settings.tasksFolder + "/")
		);
	}

	private async loadStatusLog() {
		const adapter = this.app.vault.adapter;
		const path = this.settings.statusLogPath;
		try {
			if (await adapter.exists(path)) {
				this.statusLog = new StatusLog(parseLog(await adapter.read(path)));
			}
		} catch (err) {
			console.error("[doomd] Could not read the status log, starting from empty", err);
		}
	}

	/** Report one task's current status from the metadata cache */
	private trackStatus(file: TFile) {
		const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
		if (!fm) return;
		const status = String(fm.status ?? "inbox");
		this.appendEvents([this.statusLog.observe(file.path, status)]);
	}

	/** Compare every task file with the log (startup catch-up) */
	private reconcileStatusLog() {
		const folder = this.app.vault.getAbstractFileByPath(this.settings.tasksFolder);
		if (!(folder instanceof TFolder)) return;
		const statuses = new Map<string, string>();
		const present = new Set<string>();
		const walk = (f: TFolder) => {
			for (const child of f.children) {
				if (child instanceof TFolder) walk(child);
				else if (this.isTaskFile(child)) {
					present.add(child.path);
					const fm = this.app.metadataCache.getFileCache(child)?.frontmatter;
					if (fm) statuses.set(child.path, String(fm.status ?? "inbox"));
				}
			}
		};
		walk(folder);
		this.appendEvents(this.statusLog.reconcile(statuses, present));
	}

	/** Append events to the log file, one write at a time so lines never interleave */
	private appendEvents(events: (StatusEvent | null)[]) {
		const text = events.filter((e): e is StatusEvent => e !== null).map(serializeEvent).join("");
		if (!text) return;
		const path = this.settings.statusLogPath;
		this.writeQueue = this.writeQueue
			.then(async () => {
				const adapter = this.app.vault.adapter;
				const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
				if (dir && !(await adapter.exists(dir))) await adapter.mkdir(dir);
				await adapter.append(path, text);
			})
			.catch((err) => console.error("[doomd] Could not write the status log", err));
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			(await this.loadData()) as Partial<DoomdSettings>
		);
		this.sanitizePaths();
	}

	async saveSettings() {
		this.sanitizePaths();
		await this.saveData(this.settings);
		this.store.setFolder(this.settings.tasksFolder);
	}

	private sanitizePaths() {
		this.settings.tasksFolder = this.settings.tasksFolder.replace(/\/+$/, "");
		this.settings.projectsFolder = this.settings.projectsFolder.replace(/\/+$/, "");
	}
}
