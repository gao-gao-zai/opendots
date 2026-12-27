// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

const id = z.string().min(1).max(256);
export const ConsolePermission = z.enum(["create", "revise", "control", "request", "accept", "ask", "talk", "plan", "inbox", "write", "verify", "directory",
  "steps", "review", "dotControl"]);
export type ConsolePermission = z.infer<typeof ConsolePermission>;
export const ConsoleAdmin = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("start"), address: z.string().max(64), host: z.string().max(253),
    port: z.int().min(1024).max(65535), label: z.string().trim().min(1).max(60),
    cert: z.string().max(65_536), key: z.string().max(16_384), acknowledge: z.literal(true) }),
  z.strictObject({ action: z.enum(["stop", "invite"]) }),
  z.strictObject({ action: z.literal("approve"), id, check: id, hours: z.int().min(1).max(168),
    targets: z.array(id).min(1).max(128), permissions: z.array(ConsolePermission).max(ConsolePermission.options.length),
    maxUsd: z.number().min(0.01).max(10000) }),
  z.strictObject({ action: z.literal("revoke"), id }),
  z.strictObject({ action: z.literal("trust"), id, fingerprint: z.string().regex(/^[a-f0-9]{32}$/), passphrase: z.string().min(1).max(1024) }),
  z.strictObject({ action: z.literal("verify"), id, passphrase: z.string().min(1).max(1024) }),
]);
export type ConsoleAdmin = z.infer<typeof ConsoleAdmin>;
export interface ConsoleAudit {
  device: string; label: string; operation: string; at: number; target: string;
  outcome: string; command: string; machine: string; revision: number | null;
}
export interface ConsoleInfo {
  origin: string | null;
  invitation?: string;
  candidates: { id: string; check: string; label: string; expires: number }[];
  devices: { id: string; label: string; last: number; expires: number; passkey?: { fingerprint: string; trusted: boolean }; permissions: ConsolePermission[]; targets: string[] }[];
  approvals: { id: string; summary: string; expires: number }[];
  targets: { id: string; label: string }[];
  recent: ConsoleAudit[];
}
