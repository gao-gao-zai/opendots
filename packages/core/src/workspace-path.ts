// SPDX-License-Identifier: GPL-3.0-or-later
import { posixAbsPathProblem } from "@opendots/contracts";

/** Compare only paths on the same machine. Remote paths are canonical POSIX
 * paths. Local paths can originate in Windows records replayed on another OS. */
export function workspacePathKey(path: string, machineId: string | null): string | null {
  if (machineId !== null) return posixAbsPathProblem(path) ? null : path;
  if (!path || /[\0\r\n]/.test(path)) return null;
  const windows = /^[A-Za-z]:[\\/]/.test(path);
  if (!windows && !path.startsWith("/")) return null;
  const pieces = windows ? path.slice(2).replaceAll("\\", "/").split("/") : path.split("/");
  const parts: string[] = [];
  for (const part of pieces) {
    if (!part || part === ".") continue;
    // Do not reduce a parent traversal lexically across a possible symlink.
    if (part === ".." || (windows && /[. ]$|:/.test(part))) return null;
    parts.push(part);
  }
  const key = "/" + parts.join("/");
  return windows ? (path.slice(0, 2) + key).toLowerCase() : key;
}
