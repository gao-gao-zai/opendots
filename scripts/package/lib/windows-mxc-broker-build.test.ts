// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { BundleManifest } from "./manifest.ts";
import { windowsMxcBrokerFindings } from "./windows-mxc-broker-build.ts";

const manifest = (sources: string[]): BundleManifest => ({ artifact: "windows-mxc-broker.mjs", sources, lineSources: [] });
describe("MXC broker bundle boundary", () => {
  it("accepts the standalone broker with only Node builtins and a runtime absolute SDK import", () => {
    expect(windowsMxcBrokerFindings(manifest(["C:/repo/packages/server/src/builtin/windows-mxc-broker.ts", "C:/repo/packages/server/src/builtin/windows-mxc-broker-main.ts", "C:/repo/packages/server/src/process/quote.ts"]), 'import fs from "node:fs"; const sdk = await import(sdkUrl);')).toEqual([]);
  });
  it("rejects SDK or unrelated platform modules embedded in the bundle", () => {
    for (const source of ["C:/repo/node_modules/@microsoft/mxc-sdk/dist/v1/index.js", "C:/repo/packages/server/src/app.ts"]) expect(windowsMxcBrokerFindings(manifest([source]), "")).toHaveLength(1);
  });
  it("rejects static imports that would depend on ambient package resolution", () => {
    expect(windowsMxcBrokerFindings(manifest([]), 'import {spawn} from "@microsoft/mxc-sdk/v1";')[0]).toContain("unexpected external module");
  });
});
