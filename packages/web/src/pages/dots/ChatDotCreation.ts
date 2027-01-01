// SPDX-License-Identifier: GPL-3.0-or-later
import { createContext } from "react";
import type { ChatDotDraft } from "./chatDotDraft.ts";

// Keep the draft in the current tab's React tree. Neither URLs nor model
// suggestions can supply a project, a runtime, or an authorization.
export type ChatDotCreation = { draft: ChatDotDraft; returnTo: string; complete?: () => void };
export const ChatDotCreationContext = createContext<((intent: ChatDotCreation) => void) | null>(null);
