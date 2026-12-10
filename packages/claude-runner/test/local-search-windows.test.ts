// SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SearchSnapshotRequest } from "../src/local-search.ts";
import { windowsSearchSnapshot } from "../src/local-search-windows.ts";

function request(root: string, over: Partial<SearchSnapshotRequest> = {}): SearchSnapshotRequest {
  return { root, cwd: root, denyRead: [], contents: true, maxEntries: 100, maxFileBytes: 1024, maxTotalBytes: 4096, maxDepth: 8, ...over };
}

// Paths and the original DACL are data, never interpolated into the fixed script.
const ACL_SCRIPT = String.raw`
$ErrorActionPreference='Stop'
$file=$env:OPENDOTS_SEARCH_ACL_FILE
$acl=Get-Acl -LiteralPath $file
switch($env:OPENDOTS_SEARCH_ACL_ACTION) {
  'read' {
    [Console]::Out.Write($acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access))
  }
  'deny-data' {
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $metadata=[Security.AccessControl.FileSystemRights]::ReadAttributes -bor [Security.AccessControl.FileSystemRights]::Synchronize
    $allow=[Security.AccessControl.FileSystemAccessRule]::new($sid,$metadata,[Security.AccessControl.AccessControlType]::Allow)
    $deny=[Security.AccessControl.FileSystemAccessRule]::new($sid,[Security.AccessControl.FileSystemRights]::ReadData,[Security.AccessControl.AccessControlType]::Deny)
    $acl.AddAccessRule($allow)
    $acl.AddAccessRule($deny)
    Set-Acl -LiteralPath $file -AclObject $acl
  }
  'probe' {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OpenDotsSearchAclFixture {
  [StructLayout(LayoutKind.Sequential)] struct UnicodeString {
    public ushort Length, MaximumLength; public IntPtr Buffer;
  }
  [StructLayout(LayoutKind.Sequential)] struct ObjectAttributes {
    public int Length; public IntPtr RootDirectory, ObjectName; public uint Attributes;
    public IntPtr SecurityDescriptor, SecurityQualityOfService;
  }
  [StructLayout(LayoutKind.Sequential)] struct IoStatus { public IntPtr Status, Information; }
  [DllImport("ntdll.dll")] static extern int NtCreateFile(out IntPtr handle, uint access, ref ObjectAttributes attributes,
    out IoStatus status, IntPtr allocation, uint fileAttributes, uint share, uint disposition, uint options, IntPtr ea, uint eaLength);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static string Open(string file, uint access) {
    string name = "\\??\\" + file;
    IntPtr text = Marshal.StringToHGlobalUni(name), unicode = IntPtr.Zero, handle = IntPtr.Zero;
    try {
      UnicodeString us = new UnicodeString { Length=checked((ushort)(name.Length*2)),
        MaximumLength=checked((ushort)(name.Length*2+2)), Buffer=text };
      unicode = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
      Marshal.StructureToPtr(us, unicode, false);
      ObjectAttributes attributes = new ObjectAttributes { Length=Marshal.SizeOf(typeof(ObjectAttributes)),
        ObjectName=unicode, Attributes=0x1040 };
      IoStatus io;
      // Match the search policy open: no reparse/recall, sharing READ|WRITE without DELETE.
      int status = NtCreateFile(out handle, access, ref attributes, out io, IntPtr.Zero, 0, 3, 1, 0x00600020, IntPtr.Zero, 0);
      return unchecked((uint)status).ToString("X8");
    } finally {
      if (handle != IntPtr.Zero && handle != new IntPtr(-1)) CloseHandle(handle);
      if (unicode != IntPtr.Zero) Marshal.FreeHGlobal(unicode);
      Marshal.FreeHGlobal(text);
    }
  }
}
'@
    @{ metadataStatus=[OpenDotsSearchAclFixture]::Open($file,0x100080); dataStatus=[OpenDotsSearchAclFixture]::Open($file,0x100081) } | ConvertTo-Json -Compress
  }
  'restore' {
    $acl.SetSecurityDescriptorSddlForm($env:OPENDOTS_SEARCH_ACL_ORIGINAL,[Security.AccessControl.AccessControlSections]::Access)
    Set-Acl -LiteralPath $file -AclObject $acl
  }
  default { throw 'Unknown fixture ACL action' }
}
`;

function fixtureAcl(file: string, action: "read" | "deny-data" | "probe" | "restore", original = ""): string {
  const executable = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return execFileSync(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ACL_SCRIPT, "utf16le").toString("base64")], {
    env: { ...process.env, OPENDOTS_SEARCH_ACL_FILE: file, OPENDOTS_SEARCH_ACL_ACTION: action, OPENDOTS_SEARCH_ACL_ORIGINAL: original },
    encoding: "utf8", windowsHide: true, timeout: 10_000,
  }).trim();
}

describe("Windows 搜索入口的无 I/O 拒绝", () => {
  it("拒绝 UNC、设备、盘符相对路径、父目录和 ADS", async () => {
    for (const root of ["\\\\server\\share", "\\\\?\\C:\\work", "\\.\\pipe\\work", "C:work", "C:\\work\\..\\secret", "C:\\work\\file:stream", "C:\\work\\NUL.txt"]) {
      await expect(windowsSearchSnapshot(request(root))).rejects.toThrow(/路径|设备|数据流/);
    }
  });
  it("own 例外不能覆盖自身和内部明确禁读路径", async () => {
    const own = "C:\\private\\agent";
    await expect(windowsSearchSnapshot(request(own, { tmpDir: own, denyRead: [own] }))).rejects.toThrow("拒绝读取");
    await expect(windowsSearchSnapshot(request(`${own}\\secret`, { tmpDir: own, denyRead: [`${own}\\secret`] }))).rejects.toThrow("拒绝读取");
  });
  it("预算和授权范围不明时在启动进程之前拒绝", async () => {
    await expect(windowsSearchSnapshot(request("C:\\outside", { cwd: "C:\\work" }))).rejects.toThrow("只允许");
    await expect(windowsSearchSnapshot(request("C:\\work", { maxEntries: 10001 }))).rejects.toThrow("预算");
  });
});

describe.skipIf(process.platform !== "win32")("Windows 受控搜索快照（不调用 CLI 或模型）", () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "od-windows-search-"));
    root = path.join(base, "工作区 workspace");
    fs.mkdirSync(root);
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  it("读普通文件并跳过 junction、硬链接及拒读子树", async () => {
    fs.writeFileSync(path.join(root, "ok.txt"), "hello 本地\n");
    const blocked = path.join(root, "拒读目录");
    fs.mkdirSync(blocked);
    fs.writeFileSync(path.join(blocked, "secret.txt"), "never return this");
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "never return this either");
    fs.symlinkSync(outside, path.join(root, "junction"), "junction");
    fs.writeFileSync(path.join(root, "original.txt"), "hard linked");
    fs.linkSync(path.join(root, "original.txt"), path.join(root, "alias.txt"));
    const snapshot = await windowsSearchSnapshot(request(root, { denyRead: [blocked] }));
    expect(snapshot.entries).toEqual([{ path: path.join(root, "ok.txt"), directory: false, text: "hello 本地\n" }]);
    expect(snapshot.skipped).toBeGreaterThanOrEqual(4);
  }, 30_000);

  it("深度 1 只枚举直接子项，文件根返回单个文本快照", async () => {
    const nested = path.join(root, "nested");
    fs.mkdirSync(nested);
    const file = path.join(nested, "a.txt");
    fs.writeFileSync(file, "one file\n");
    const shallow = await windowsSearchSnapshot(request(root, { maxDepth: 1, contents: false }));
    expect(shallow.entries).toEqual([{ path: nested, directory: true }]);
    expect(shallow.truncated).toBe(true);
    expect((await windowsSearchSnapshot(request(file, { cwd: root }))).entries).toEqual([{ path: file, directory: false, text: "one file\n" }]);
  }, 60_000);

  it("own 只绕过祖先 deny，内部 deny 子树仍然跳过", async () => {
    const own = path.join(base, "agent");
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, "allowed.txt"), "allowed");
    const secret = path.join(own, "secret");
    fs.mkdirSync(secret);
    fs.writeFileSync(path.join(secret, "hidden.txt"), "hidden");
    const snapshot = await windowsSearchSnapshot(request(own, { cwd: root, stateDir: own, denyRead: [base, secret] }));
    expect(snapshot.entries).toEqual([{ path: path.join(own, "allowed.txt"), directory: false, text: "allowed" }]);
    expect(snapshot.skipped).toBeGreaterThan(0);
  }, 30_000);

  it("活跃写句柄的拒读数据库仅核对名称，不阻断正常搜索", async () => {
    const database = path.join(root, "active.sqlite");
    fs.writeFileSync(database, "private database contents");
    fs.writeFileSync(path.join(root, "allowed.txt"), "public text");
    const writing = fs.openSync(database, "r+");
    try {
      const snapshot = await windowsSearchSnapshot(request(root, { denyRead: [database] }));
      expect(snapshot.entries).toEqual([{ path: path.join(root, "allowed.txt"), directory: false, text: "public text" }]);
      expect(snapshot.skipped).toBeGreaterThan(0);
    } finally { fs.closeSync(writing); }
  }, 30_000);

  it("拒读文件只允许属性查询时，仍可搜索公开文件且不泄漏禁读数据", async () => {
    const blocked = path.join(root, "拒读内容.txt");
    const visible = path.join(root, "public.txt");
    const secret = "ACL protected secret must never appear in search results";
    fs.writeFileSync(blocked, secret);
    fs.writeFileSync(visible, "public text");
    const original = fixtureAcl(blocked, "read");
    expect(original).toMatch(/^D:/);
    try {
      expect(JSON.parse(fixtureAcl(blocked, "probe"))).toEqual({ metadataStatus: "00000000", dataStatus: "00000000" });
      fixtureAcl(blocked, "deny-data");
      expect(fs.statSync(blocked).isFile()).toBe(true);
      // Elevated Node/libuv may read through the DACL with backup privileges.
      // Check the exact non-backup NT access used by search, including the old data-read mask.
      expect(JSON.parse(fixtureAcl(blocked, "probe"))).toEqual({ metadataStatus: "00000000", dataStatus: "C0000022" });
      for (const contents of [true, false]) {
        const snapshot = await windowsSearchSnapshot(request(root, { denyRead: [blocked], contents }));
        expect(snapshot.entries).toEqual([{ path: visible, directory: false, ...(contents ? { text: "public text" } : {}) }]);
        expect(snapshot.skipped).toBeGreaterThan(0);
        expect(JSON.stringify(snapshot)).not.toContain(secret);
      }
    } finally {
      // Restore only this fixture file's original DACL before afterEach removes base.
      fixtureAcl(blocked, "restore", original);
    }
    expect(JSON.parse(fixtureAcl(blocked, "probe"))).toEqual({ metadataStatus: "00000000", dataStatus: "00000000" });
    expect(fs.readFileSync(blocked, "utf8")).toBe(secret);
  }, 60_000);

  it("按项数和文本字节预算停止，取消后不启动后端", async () => {
    fs.writeFileSync(path.join(root, "a.txt"), "aaaaaaaa");
    fs.writeFileSync(path.join(root, "b.txt"), "bbbbbbbb");
    const limited = await windowsSearchSnapshot(request(root, { maxEntries: 1, contents: false }));
    expect(limited.entries).toHaveLength(1);
    expect(limited.truncated).toBe(true);
    const oversized = await windowsSearchSnapshot(request(root, { maxFileBytes: 2 }));
    expect(oversized.entries).toEqual([]);
    expect(oversized.truncated).toBe(true);
    const controller = new AbortController();
    controller.abort();
    await expect(windowsSearchSnapshot(request(root), controller.signal)).rejects.toThrow();
  }, 60_000);
});
