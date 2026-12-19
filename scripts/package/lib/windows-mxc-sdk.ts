// SPDX-License-Identifier: GPL-3.0-or-later
// The SDK remains an independently loadable, hashed Windows-only dependency tree.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { BundledPackage } from "./manifest.ts";

export const WINDOWS_MXC_SDK_VERSION = "1.2.0";
export const WINDOWS_MXC_SDK_DIRECTORY = "windows-mxc-sdk";
export const WINDOWS_MXC_SDK_ENTRY = "node_modules/@microsoft/mxc-sdk/dist/v1/index.js";
export const WINDOWS_MXC_REQUIRED_FILES = [
  WINDOWS_MXC_SDK_ENTRY,
  "node_modules/@microsoft/mxc-sdk/package.json",
  "node_modules/@microsoft/mxc-sdk/bin/x64/mxc_ffi.dll",
  "node_modules/@microsoft/mxc-sdk/bin/x64/wxc-exec.exe",
  "node_modules/koffi/package.json",
  "node_modules/node-pty/package.json",
  "node_modules/node-pty/prebuilds/win32-x64/conpty.node",
  "node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node",
] as const;

export interface WindowsMxcSdkManifest {
  version: 1;
  sdkVersion: typeof WINDOWS_MXC_SDK_VERSION;
  /** '.' for the relocatable packaged tree; an absolute node_modules root in development. */
  root: string;
  files: Record<string, string>;
}
interface PackageJson { name: string; version: string; license?: string; dependencies?: Record<string, string> }
interface SdkFile { source: string; destination: string }
export interface WindowsMxcSdkClosure { files: SdkFile[]; packages: BundledPackage[] }

const slash = (value: string): string => value.replaceAll("\\", "/");
const ownLicense = /^(?:licen[cs]e|copying|notice|third[-_]party[-_]notices)(?:[-_.].*)?$/i;

/** No compiler sources, tests, non-Windows binaries, or other architectures. */
export function includeWindowsMxcSdkFile(name: string, file: string): boolean {
  if (file === "package.json" || ownLicense.test(file.split("/")[0]!)) return true;
  if (/\.test\.[cm]?js(?:\.map)?$/.test(file)) return false;
  if (name === "@microsoft/mxc-sdk") return file.startsWith("dist/") || /^bin\/x64\/(?:[^/]+\.(?:dll|exe)|_manifest\/.*)$/.test(file);
  if (name === "node-pty") return file.startsWith("lib/") || file.startsWith("third_party/") || /^(?:prebuilds\/win32-x64|build\/(?:Release|Debug))\//.test(file) && !file.endsWith(".pdb");
  if (name === "koffi") return /\.(?:js|cjs|json)$/.test(file) && !/^(?:test|tests|doc|docs|vendor|build|benchmark|benchmarks)\//.test(file);
  if (name === "@koromix/koffi-win32-x64") return file.startsWith("win32_x64/") || file === "index.js";
  if (name === "semver") return /\.(?:js|json)$/.test(file);
  // node-addon-api is a declared node-pty dependency. Its published package is
  // small and includes the licenses for its headers; never run its scripts.
  if (name === "node-addon-api") return !/^(?:test|tests)\//.test(file);
  throw new Error(`Windows MXC SDK has an unaudited dependency: ${name}`);
}

async function filesUnder(directory: string, prefix = "", skipNestedModules = true): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (skipNestedModules && entry.name === "node_modules") continue;
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(directory, entry.name), info = await lstat(full);
    if (info.isSymbolicLink()) throw new Error(`SDK package contains a symbolic link: ${name}`);
    if (info.isDirectory()) result.push(...await filesUnder(full, name, skipNestedModules));
    else if (info.isFile()) result.push(name);
    else throw new Error(`SDK package contains a special file: ${name}`);
  }
  return result.sort();
}

async function packageDirectory(name: string, from: string): Promise<string> {
  const require = createRequire(join(from, "package.json"));
  try { return dirname(await realpath(require.resolve(`${name}/package.json`))); }
  catch {
    // Some packages export only their runtime entry. Resolve that entry and
    // walk to the package's own metadata, rather than guessing a pnpm path.
    let directory = dirname(await realpath(require.resolve(name)));
    for (;;) {
      try {
        const metadata = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as PackageJson;
        if (metadata.name === name) return directory;
      } catch { /* Continue through source subdirectories. */ }
      const parent = dirname(directory);
      if (parent === directory) throw new Error(`Cannot resolve SDK dependency metadata: ${name}`);
      directory = parent;
    }
  }
}

export async function collectWindowsMxcSdk(repoRoot: string): Promise<WindowsMxcSdkClosure> {
  const files: SdkFile[] = [], packages: BundledPackage[] = [], seen = new Map<string, string>();
  const visit = async (name: string, from: string): Promise<void> => {
    if (!["@microsoft/mxc-sdk", "koffi", "@koromix/koffi-win32-x64", "node-pty", "node-addon-api", "semver"].includes(name)) throw new Error(`Windows MXC SDK has an unaudited dependency: ${name}`);
    const directory = await packageDirectory(name, from);
    const metadata = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as PackageJson;
    if (metadata.name !== name || typeof metadata.version !== "string") throw new Error(`Invalid SDK dependency metadata: ${name}`);
    if (seen.has(name)) {
      if (seen.get(name) !== metadata.version) throw new Error(`SDK dependency cannot be flattened across versions: ${name}`);
      return;
    }
    if (name === "@microsoft/mxc-sdk" && metadata.version !== WINDOWS_MXC_SDK_VERSION) throw new Error(`Expected MXC SDK ${WINDOWS_MXC_SDK_VERSION}, found ${metadata.version}`);
    seen.set(name, metadata.version);
    packages.push({ name, version: metadata.version, dir: slash(directory), artifacts: [WINDOWS_MXC_SDK_DIRECTORY], license: metadata.license ?? null });
    for (const file of await filesUnder(directory)) {
      if (includeWindowsMxcSdkFile(name, file)) files.push({ source: join(directory, file), destination: `node_modules/${name}/${file}` });
    }
    for (const dependency of Object.keys(metadata.dependencies ?? {}).sort()) await visit(dependency, directory);
    if (name === "koffi") await visit("@koromix/koffi-win32-x64", directory);
  };
  await visit("@microsoft/mxc-sdk", resolve(repoRoot));
  const destinations = new Set(files.map(file => file.destination));
  for (const needed of WINDOWS_MXC_REQUIRED_FILES) if (!destinations.has(needed)) throw new Error(`Windows MXC SDK runtime file is missing: ${needed}`);
  return { files: files.sort((a, b) => a.destination.localeCompare(b.destination)), packages: packages.sort((a, b) => a.name.localeCompare(b.name)) };
}

const hash = async (file: string): Promise<string> => createHash("sha256").update(await readFile(file)).digest("hex");

export async function writeDevelopmentWindowsMxcSdkManifest(repoRoot: string, outDir = join(repoRoot, "packages", "server", "dist")): Promise<string> {
  const closure = await collectWindowsMxcSdk(repoRoot), root = await realpath(join(repoRoot, "node_modules"));
  const files: Record<string, string> = {};
  for (const file of closure.files) {
    const canonical = await realpath(file.source), key = slash(relative(root, canonical));
    if (!key || key.startsWith("../") || isAbsolute(key)) throw new Error("MXC SDK dependency leaves the trusted node_modules root");
    files[key] = await hash(canonical);
  }
  await mkdir(outDir, { recursive: true });
  const target = join(outDir, "windows-mxc-sdk-manifest.json");
  await writeFile(target, JSON.stringify({ version: 1, sdkVersion: WINDOWS_MXC_SDK_VERSION, root, files } satisfies WindowsMxcSdkManifest) + "\n");
  return target;
}

export async function stageWindowsMxcSdk(repoRoot: string, destination: string): Promise<WindowsMxcSdkClosure> {
  const closure = await collectWindowsMxcSdk(repoRoot), files: Record<string, string> = {};
  await mkdir(destination, { recursive: true });
  for (const file of closure.files) {
    const target = join(destination, file.destination);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(file.source, target, constants.COPYFILE_EXCL);
    const digest = await hash(target);
    if (digest !== await hash(file.source)) throw new Error(`MXC SDK changed during packaging: ${file.destination}`);
    files[file.destination] = digest;
  }
  await writeFile(join(destination, "manifest.json"), JSON.stringify({ version: 1, sdkVersion: WINDOWS_MXC_SDK_VERSION, root: ".", files } satisfies WindowsMxcSdkManifest) + "\n", { flag: "wx" });
  return closure;
}

/** Verify every copied DLL/addon/JS file and reject additions as well as omissions. */
export async function verifyPackagedWindowsMxcSdk(directory: string): Promise<string[]> {
  const problems: string[] = [];
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as WindowsMxcSdkManifest;
  if (manifest.version !== 1 || manifest.sdkVersion !== WINDOWS_MXC_SDK_VERSION || manifest.root !== "." || !manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)) throw new Error("Invalid packaged MXC SDK manifest");
  const actual = new Set((await filesUnder(directory, "", false)).filter(file => file !== "manifest.json"));
  for (const [file, expected] of Object.entries(manifest.files)) {
    // eslint-disable-next-line no-control-regex -- Manifest paths cannot contain Windows aliases or NUL.
    if (!file.startsWith("node_modules/") || file.split("/").some(part => !part || part === "." || part === "..") || /[\\:\0]/.test(file) || typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) throw new Error("Invalid MXC SDK manifest file");
    if (!actual.delete(file)) problems.push(`MXC SDK file missing: ${file}`);
    else if (await hash(join(directory, file)) !== expected) problems.push(`MXC SDK hash mismatch: ${file}`);
  }
  for (const file of actual) problems.push(`MXC SDK file is not in the manifest: ${file}`);
  for (const file of WINDOWS_MXC_REQUIRED_FILES) if (!(file in manifest.files)) problems.push(`MXC SDK required file missing from manifest: ${file}`);
  return problems;
}
