// SPDX-License-Identifier: GPL-3.0-or-later
// 运行记录（m7-spec 4.2）：`clients/<实例编号>/runs/<进程编号>.json`。写临时文件、fsync、rename、再 fsync 目录。
// 删记录只有两种时候：本机发了 proc.forget；助手确认整棵树没了并且结果报回了本机（4.4）。
import { randomBytes } from "node:crypto";
import { open, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { posix } from "node:path";
import { z } from "zod";
import { bootIdHex, helperContainerSchema, PROC_KINDS, processIdSchema, sha256Hex } from "../protocol/schema.ts";

const descendantSchema = z.object({ pid: z.number().int().min(1), startTicks: z.number().int().min(0) }).strict();
export type Descendant = z.infer<typeof descendantSchema>;

/** 一个运行记录最多记多少个后代（4.1"定期记下后代列表"）。 */
export const MAX_DESCENDANTS = 1024;

export const runRecordSchema = z
  .object({
    v: z.literal(1),
    processId: processIdSchema,
    kind: z.enum(PROC_KINDS),
    /**
     * starting：写在起进程之前（只有标记，pid、容器还不知道）；助手在这之后、写完整记录之前死了，
     * 下次清理按标记扫 /proc 找。running：进程起来了。
     */
    phase: z.enum(["starting", "running"]),
    container: helperContainerSchema.nullable(),
    pid: z.number().int().min(1).nullable(),
    startTicks: z.number().int().min(0).nullable(),
    cmdlineHash: sha256Hex,
    bootId: bootIdHex,
    /** 起进程时的身份（4.4 核对用）。 */
    identity: z.object({ machineIdHash: sha256Hex, uid: z.number().int().min(0) }).strict(),
    /** 环境变量标记 `OPENDOTS_RUN=<值>` 里的值（4.1）。 */
    marker: z.string().min(1).max(256),
    /** 进程组方式下定期记下的后代（4.1）。 */
    descendants: z.array(descendantSchema).max(MAX_DESCENDANTS),
    scratch: z.string().max(4096).nullable(),
    createdAt: z.string().max(64),
    /**
     * helper：助手自己起、自己管的进程（clone，10.3）。本机库里没有它的进程记录：不经 proc.*，不进 HELLO 的清理结果，
     * 确认没了就连记录带 scratch 一起删。没有这一项的是本机经 proc.spawn 起的。
     */
    owner: z.literal("helper").optional(),
  })
  .strict();
export type RunRecord = z.infer<typeof runRecordSchema>;

const FILE_RE = /^([A-Za-z0-9_:-]{1,128})\.json$/;

export class RunStore {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  file(processId: string): string {
    if (!processIdSchema.safeParse(processId).success) throw new Error(`进程编号不合格：${processId}`);
    return posix.join(this.dir, `${processId}.json`);
  }

  /** 写记录：临时文件 → fsync → rename → fsync 目录。返回时记录已经落盘。 */
  async write(rec: RunRecord): Promise<void> {
    const data = Buffer.from(`${JSON.stringify(runRecordSchema.parse(rec))}\n`, "utf8");
    const target = this.file(rec.processId);
    const tmp = posix.join(this.dir, `.${rec.processId}.${randomBytes(4).toString("hex")}.tmp`);
    const fh = await open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await rename(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
    await this.syncDir();
  }

  private async syncDir(): Promise<void> {
    const d = await open(this.dir, "r");
    try {
      await d.sync();
    } finally {
      await d.close();
    }
  }

  async remove(processId: string): Promise<void> {
    await rm(this.file(processId), { force: true });
    await this.syncDir().catch(() => {});
  }

  /** 读全部记录。解析不了的、文件名不对的放进 bad（文件名），不删，记日志。没写完的临时文件删掉。 */
  async readAll(): Promise<{ records: RunRecord[]; bad: string[] }> {
    const records: RunRecord[] = [];
    const bad: string[] = [];
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return { records, bad };
    }
    for (const name of names.sort()) {
      if (name.startsWith(".") && name.endsWith(".tmp")) {
        await rm(posix.join(this.dir, name), { force: true }).catch(() => {});
        continue;
      }
      const m = FILE_RE.exec(name);
      if (m === null) {
        bad.push(name);
        continue;
      }
      try {
        const rec = runRecordSchema.parse(JSON.parse(await readFile(posix.join(this.dir, name), "utf8")));
        if (rec.processId !== m[1]) throw new Error("文件名和记录里的进程编号不一样");
        records.push(rec);
      } catch {
        bad.push(name);
      }
    }
    return { records, bad };
  }
}
