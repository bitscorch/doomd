import { defineConfig } from "@playwright/test";

export default defineConfig({
	testDir: "./tests/e2e",
	timeout: 30000,
	// Every spec launches Obsidian with the same config dir, port and vault, so they cannot run in parallel
	workers: 1,
	use: {
		trace: "on-first-retry",
	},
});
