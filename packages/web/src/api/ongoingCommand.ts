// SPDX-License-Identifier: GPL-3.0-or-later
import { useRef, useState } from "react";
import { sha256Hex } from "@opendots/contracts";
import { useServices } from "./services.ts";
import { useReadOnly } from "../lib/readOnly.ts";

/** Retain the same opaque command ID after an unknown response, including reloads.
 * Only a hash and UUID are stored; the draft and source text stay out of storage. */
function signatureOf(path: string, body: unknown) {
  const watch = path === "/watches" && body && typeof body === "object" && "proof" in body;
  return JSON.stringify([path, watch ? { ...body, proof: undefined } : body]);
}
export function ongoingCommandId(path: string, body: unknown, next: () => string = () => crypto.randomUUID()) {
  const key = "opendots:ongoing-command:" + sha256Hex(signatureOf(path, body));
  let id = "";
  try { id = sessionStorage.getItem(key) ?? ""; } catch { /* SSR or unavailable storage. */ }
  if (!id) { id = next(); try { sessionStorage.setItem(key, id); } catch { /* The mounted hook retains it. */ } }
  return { id, key };
}
export function useOngoingCommand() {
  const { api, live, queryClient } = useServices();
  const readOnly = useReadOnly();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const lock = useRef(false);
  const unknown = useRef<{ signature: string; id: string; key: string } | null>(null);
  const run = async <T,>(path: string, body: Record<string, unknown>): Promise<T> => {
    if (lock.current || readOnly || !live.isLive()) throw new Error("请恢复连接并重新核对后再操作。");
    lock.current = true; setBusy(true); setError(null);
    const signature = signatureOf(path, body);
    const attempt = unknown.current?.signature === signature ? unknown.current : { signature, ...ongoingCommandId(path, body) };
    unknown.current = attempt;
    try {
      const response = await api.post<T>(path, { ...body, commandId: attempt.id });
      unknown.current = null;
      try { sessionStorage.removeItem(attempt.key); } catch { /* Storage is optional. */ }
      for (const prefix of ["watches", "experiences", "activity", "restrictedDialogue", "conversationPlans"]) void queryClient.invalidateQueries({ queryKey: [prefix] });
      return response;
    } catch (cause) { setError(cause); throw cause; }
    finally { lock.current = false; setBusy(false); }
  };
  return { run, busy, error };
}
