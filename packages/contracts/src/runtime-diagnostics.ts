// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
export const RuntimeDiagnostic = z.object({
  reason: z.enum(["not_found", "configured_path_invalid", "version_unreadable", "not_logged_in", "permission_denied", "unknown"]),
  nextAction: z.string(),
});
export type RuntimeDiagnostic = z.infer<typeof RuntimeDiagnostic>;
