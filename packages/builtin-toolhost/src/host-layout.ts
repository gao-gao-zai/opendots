// SPDX-License-Identifier: GPL-3.0-or-later
import { basename, dirname, join } from "node:path";
import type { ToolHostConfig } from "./protocol.ts";

/** Only the platform's fixed host-work layout may use an output directory outside tmp. */
export function managedHostLayout(config: Pick<ToolHostConfig, "root" | "tmpDir" | "outputDir" | "hostWorkRoot">): boolean {
  const env = dirname(config.root);
  const agent = dirname(env);
  return config.hostWorkRoot !== undefined && dirname(agent) === config.hostWorkRoot &&
    /^[a-f0-9]{12}$/.test(basename(agent)) && /^env-[1-9]\d*$/.test(basename(env)) &&
    config.root === join(env, "work") && config.tmpDir === join(env, "tmp") && config.outputDir === join(env, "output");
}
