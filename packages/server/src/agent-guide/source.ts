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
  const schema = digest(["settings", "cache", "config-changes"]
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
export const expected = "a53a76a559615e901b73bb3b4a9d1058ccffceb70355f2e19d6bc7e9785efdc1";

export function matches(manual: Manual): boolean {
  return /^(?:source|[a-f0-9]{40})$/.test(manual.build) &&
    manual.entries.length === chapters.length &&
    manual.entries.every((e, i) => e.id === chapters[i] && digest(e.body) === e.digest) &&
    fingerprint(manual) === expected;
}
