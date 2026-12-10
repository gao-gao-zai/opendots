// SPDX-License-Identifier: GPL-3.0-or-later
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database.ts";
import { purgeLeak } from "./purge.ts";

const fault = vi.hoisted(() => ({ at: "" }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (fault.at === "write" && String(args[0]).includes(".purge-")) {
        fault.at = "";
        fs.writeFileSync(args[0], "partial", args[2]);
        throw Object.assign(new Error("test disk full"), { code: "ENOSPC" });
      }
      return fs.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      if (fault.at === "rename" && String(args[0]).includes(".purge-")) {
        fault.at = "";
        throw Object.assign(new Error("test publication failed"), { code: "EIO" });
      }
      return fs.renameSync(...args);
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  fault.at = "";
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("purge read-only files after I/O failures", () => {
  it.each(["write", "rename"])("%s failure preserves the original and permits retry", (at) => {
    const root = mkdtempSync(join(tmpdir(), "od-purge-fault-"));
    roots.push(root);
    const file = join(root, "input.md");
    const before = "source leaked-value-ZZZZ";
    writeFileSync(file, before);
    chmodSync(file, 0o444);
    const mode = statSync(file).mode & 0o777;
    const db = openDatabase(":memory:");
    const purge = () => purgeLeak(db, { reveal: () => null, values: () => [] },
      { outputsDir: root, reportsDir: join(root, "missing") },
      { values: ["leaked-value-ZZZZ"], secretNames: [] });
    try {
      fault.at = at;
      expect(purge).toThrow(at === "write" ? "test disk full" : "test publication failed");
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(statSync(file).mode & 0o777).toBe(mode);
      expect(existsSync(`${file}.purge-${process.pid}.tmp`)).toBe(false);
      expect(purge().rewrittenFiles).toBe(1);
      expect(readFileSync(file, "utf8")).not.toContain("leaked-value-ZZZZ");
      expect(statSync(file).mode & 0o777).toBe(mode);
    } finally {
      db.close();
    }
  });
});
