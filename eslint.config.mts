import tseslint from 'typescript-eslint';
import obsidianmd from "eslint-plugin-obsidianmd";
import globals from "globals";
import { globalIgnores } from "eslint/config";

export default tseslint.config(
	{
		languageOptions: {
			globals: {
				...globals.browser,
			},
			parserOptions: {
				projectService: {
					allowDefaultProject: [
						'eslint.config.js',
						'manifest.json'
					]
				},
				tsconfigRootDir: import.meta.dirname,
				extraFileExtensions: ['.json']
			},
		},
	},
	...obsidianmd.configs.recommended,
	{
		// moment is only a devDependency: tests/mocks/obsidian.ts stands in for the
		// moment export that Obsidian provides at runtime
		files: ["package.json"],
		rules: {
			"depend/ban-dependencies": ["error", { allowed: ["moment"] }],
		},
	},
	globalIgnores([
		"node_modules",
		"dist",
		"esbuild.config.mjs",
		"eslint.config.js",
		"version-bump.mjs",
		"versions.json",
		"main.js",
		// generated or unpacked, not our code
		".obsidian-unpacked",
		".obsidian-config-e2e",
		"e2e-vault",
		"test-results",
		// not part of tsconfig.json, so the type-aware rules cannot parse them
		"tests",
		"playwright.config.ts",
		"vitest.config.ts",
	]),
);
