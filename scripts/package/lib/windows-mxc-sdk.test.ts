// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectWindowsMxcSdk, includeWindowsMxcSdkFile, stageWindowsMxcSdk, verifyPackagedWindowsMxcSdk, WINDOWS_MXC_REQUIRED_FILES, writeDevelopmentWindowsMxcSdkManifest, type WindowsMxcSdkManifest } from "./windows-mxc-sdk.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "od-mxc-package-")); roots.push(root);
  const packages: Record<string, { version: string; dependencies?: Record<string, string> }> = {
    "@microsoft/mxc-sdk": { version: "1.2.0", dependencies: { koffi: "3.5.0", "node-pty": "1.1.0", semver: "7.7.4" } },
    koffi: { version: "3.5.0" }, "@koromix/koffi-win32-x64": { version: "3.5.0" },
    "node-pty": { version: "1.1.0", dependencies: { "node-addon-api": "7.1.1" } }, "node-addon-api": { version: "7.1.1" }, semver: { version: "7.7.4" },
  };
  for (const [name, metadata] of Object.entries(packages)) {
    const directory = join(root, "node_modules", name); await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ name, license: "MIT", ...metadata }));
    await writeFile(join(directory, "LICENSE"), "Synthetic MIT license fixture");
  }
  for (const file of WINDOWS_MXC_REQUIRED_FILES.filter(file => !file.endsWith("package.json"))) {
    await mkdir(dirname(join(root, file)), { recursive: true }); await writeFile(join(root, file), "synthetic native fixture");
  }
  await mkdir(join(root, "node_modules", "@microsoft", "mxc-sdk", "bin", "arm64"), { recursive: true });
  await writeFile(join(root, "node_modules", "@microsoft", "mxc-sdk", "bin", "arm64", "mxc_ffi.dll"), "excluded architecture");
  return root;
}

describe("Windows MXC SDK distributable closure", () => {
  it("copies and hashes every selected package and native file, then detects changes and additions", async () => {
    const root = await fixture(), destination = join(root, "app", "windows-mxc-sdk");
    const closure = await stageWindowsMxcSdk(root, destination);
    expect(closure.packages.map(pkg => pkg.name)).toEqual(["@koromix/koffi-win32-x64", "@microsoft/mxc-sdk", "koffi", "node-addon-api", "node-pty", "semver"]);
    expect(closure.files.some(file => file.destination.includes("arm64"))).toBe(false);
    expect(await verifyPackagedWindowsMxcSdk(destination)).toEqual([]);
    const dll = "node_modules/@microsoft/mxc-sdk/bin/x64/mxc_ffi.dll";
    await writeFile(join(destination, dll), "tampered DLL");
    expect(await verifyPackagedWindowsMxcSdk(destination)).toContain(`MXC SDK hash mismatch: ${dll}`);
    await writeFile(join(destination, "node_modules", "unexpected.js"), "unexpected module");
    expect(await verifyPackagedWindowsMxcSdk(destination)).toContain("MXC SDK file is not in the manifest: node_modules/unexpected.js");
  });

  it("development manifest points at canonical dependency files while packaged paths stay relocatable", async () => {
    const root = await fixture(), file = await writeDevelopmentWindowsMxcSdkManifest(root);
    const manifest = JSON.parse(await readFile(file, "utf8")) as WindowsMxcSdkManifest;
    expect(manifest).toMatchObject({ version: 1, sdkVersion: "1.2.0", root: join(root, "node_modules") });
    expect(manifest.files["@microsoft/mxc-sdk/dist/v1/index.js"]).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(manifest.files).every(file => !file.includes("..") && !file.includes("\\"))).toBe(true);
  });

  it("rejects an SDK version mismatch and missing native runtime before producing an installation", async () => {
    const root = await fixture();
    await rm(join(root, WINDOWS_MXC_REQUIRED_FILES[2]));
    await expect(collectWindowsMxcSdk(root)).rejects.toThrow(/runtime file is missing/);
    await writeFile(join(root, "node_modules", "@microsoft", "mxc-sdk", "package.json"), JSON.stringify({ name: "@microsoft/mxc-sdk", version: "1.3.0" }));
    await expect(collectWindowsMxcSdk(root)).rejects.toThrow(/Expected MXC SDK 1.2.0/);
  });

  it("does not ship other platform binaries, PDBs or test sources", () => {
    for (const file of ["bin/arm64/mxc_ffi.dll", "bin/x64/libmxc_ffi.so", "tests/secret.cjs"]) expect(includeWindowsMxcSdkFile("@microsoft/mxc-sdk", file)).toBe(false);
    expect(includeWindowsMxcSdkFile("node-pty", "prebuilds/win32-x64/conpty.pdb")).toBe(false);
    expect(includeWindowsMxcSdkFile("@microsoft/mxc-sdk", "bin/x64/_manifest/spdx_2.2/manifest.spdx.json")).toBe(true);
  });
});
