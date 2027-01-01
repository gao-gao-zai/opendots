// SPDX-License-Identifier: GPL-3.0-or-later
import { useWatches } from "../../api/watches.ts";
import { useActivityDisconnected } from "../../api/activity.ts";
import { Button } from "../../components/Button.tsx";

/** An empty or failed watch list never occupies or blocks ordinary chat. */
export function WatchNotice({ dotId, onOpen }: { dotId?: string; onOpen: () => void }) {
  const query = useWatches(dotId);
  const disconnected = useActivityDisconnected();
  const unread = query.error || !query.data?.enabled ? [] : query.data.items.filter(item => item.notice && !item.notice.read);
  if (!unread.length) return null;
  const newest = [...unread].sort((a, b) => b.notice!.at - a.notice!.at)[0]!;
  return <div className="notice cv-bar" role="status"><span className="grow">{unread.length} 项关注提醒 · {newest.notice!.text}{disconnected && "（上次快照）"}</span>
    <Button viewOnly size="sm" aria-label="查看关注提醒" onClick={onOpen}>查看关注提醒</Button></div>;
}
