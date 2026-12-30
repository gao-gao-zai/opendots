// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const chapters = ["overview", "runtime", "settings", "objects"] as const;
export type Chapter = typeof chapters[number];
export type Manual = {
  build: string;
  schema: string;
  skill: string;
  entries: { id: Chapter; body: string; digest: string }[];
};

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// Only the repository's fixed files are read. A tool caller never supplies a path.
export const configSkillDir = "skills/opendots-config";
const filename = (id: Chapter) => (id === "overview" ? "README" : id) + ".md";

export function loadSource(root: string, build: string): Manual {
  const read = (name: string) => readFileSync(join(root, name), "utf8").replaceAll("\r\n", "\n");
  const schema = digest(["settings", "cache", "config-changes", "config-scalars", "config-objects", "config-import", "entities", "commands", "enums",
    "private-console", "messaging", "goals", "goal-coordination", "task-coordination", "dot-brain"]
    .map(id => read("packages/contracts/src/" + id + ".ts")).join("\n"));
  return { build, schema, skill: read(configSkillDir + "/SKILL.md"), entries: chapters.map(id => {
    const body = read("docs/agent-guide/" + filename(id));
    return { id, body, digest: digest(body) };
  }) };
}

/** Assemble a portable skill from the reviewed guide. Only keep links that resolve within the copied folder. */
export function configSkillFiles(manual: Manual): Map<string, string> {
  const files = new Map([["SKILL.md", manual.skill.replaceAll("../../docs/agent-guide/", "references/")]]);
  for (const { id, body } of manual.entries) {
    const portable = body.replace(/\[([^\]\n]+)\]\(\.\.\/[^)\n]+\)/g, "$1");
    files.set("references/" + filename(id), portable);
  }
  return files;
}

// Updating the skill, a chapter or Settings requires reviewing the examples and refreshing this pin.
export function fingerprint(manual: Manual): string {
  return digest(JSON.stringify([manual.schema, digest(manual.skill), ...manual.entries.map(e => [e.id, e.digest])]));
}
export const expected = "78ae23a11f6e380dc184f0fc1deb53032b436f206d2f6c97fc1c758c8dadec3d";

export function matches(manual: Manual, runningBuild = "source"): boolean {
  return manual.build === runningBuild && /^(?:source|[a-f0-9]{40})$/.test(manual.build) &&
    typeof manual.skill === "string" && manual.entries.length === chapters.length &&
    manual.entries.every((e, i) => e.id === chapters[i] && digest(e.body) === e.digest) &&
    fingerprint(manual) === expected;
}
