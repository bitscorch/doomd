import type { BasesEntry } from "obsidian";

/** Frontmatter as read from a note: nothing about the values is known up front */
export type Frontmatter = Record<string, unknown>;

/** The frontmatter Bases attaches to an entry (not part of the public typings) */
export function entryFrontmatter(entry: BasesEntry): Frontmatter {
	return (entry as unknown as { frontmatter?: Frontmatter }).frontmatter ?? {};
}

/** A non-empty string, or null */
export function asString(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

/** An array of strings (non-strings are stringified), or an empty array */
export function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.map((v) => String(v)) : [];
}
