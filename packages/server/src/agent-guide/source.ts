// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const chapters = ["overview", "runtime", "settings", "objects"] as const;
export type Chapter = typeof chapters[number];
export type Manual = {
  build: string;
  schema: string;
  entries: { id: Chapter; body: string; digest: string }[];
};

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// Only the repository's fixed files are read. A tool caller never supplies a path.
export function loadSource(root: string, build: string): Manual {
  const read = (name: string) => readFileSync(join(root, name), "utf8").replaceAll("\r\n", "\n");
  const schema = digest(["settings", "cache", "config-changes", "config-scalars", "config-objects", "config-import", "entities", "commands", "enums",
    "private-console", "messaging", "goals", "goal-coordination", "task-coordination", "dot-brain"]
    .map(id => read("packages/contracts/src/" + id + ".ts")).join("\n"));
  return { build, schema, entries: chapters.map(id => {
    const body = read("docs/agent-guide/" + (id === "overview" ? "README" : id) + ".md");
    return { id, body, digest: digest(body) };
  }) };
}

// Updating a chapter or Settings requires reviewing the examples and refreshing this pin.
export function fingerprint(manual: Manual): string {
  return digest(JSON.stringify([manual.schema, ...manual.entries.map(e => [e.id, e.digest])]));
}
export const expected = "5c8e52b26fceda2e350dfcf13c0c5a1e3e1d7d0f47713459ed8da989b17a9493";

export function matches(manual: Manual, runningBuild = "source"): boolean {
  return manual.build === runningBuild && /^(?:source|[a-f0-9]{40})$/.test(manual.build) &&
    manual.entries.length === chapters.length &&
    manual.entries.every((e, i) => e.id === chapters[i] && digest(e.body) === e.digest) &&
    fingerprint(manual) === expected;
}
