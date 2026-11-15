// SPDX-License-Identifier: GPL-3.0-or-later
// 往 events 表追加一条事件（5.7）：流由 contracts 的 eventStream 决定，流内版本号 = 已有最大值 + 1。
// 调用方负责事务和投影；命令总线在同一个事务里先追加再投影。
import { eventStream, type EventBody, type StoredEvent } from "@opendots/contracts";
import type { Db } from "../db/database.ts";

export interface AppendEventInput {
  eventId: string;
  body: EventBody;
  commandId: string | null;
  occurredAt: string;
}

export function appendEvent(db: Db, input: AppendEventInput): StoredEvent {
  const stream = eventStream(input.body);
  const prev = db.get<{ v: number }>(
    "SELECT COALESCE(MAX(stream_version), 0) AS v FROM events WHERE stream_kind = ? AND stream_id = ?",
    stream.kind,
    stream.id,
  );
  const version = Number(prev?.v ?? 0) + 1;
  const r = db.get<{ sequence: number }>(
    "INSERT INTO events (event_id, stream_kind, stream_id, stream_version, event_type, command_id, occurred_at, payload_json) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING sequence",
    input.eventId,
    stream.kind,
    stream.id,
    version,
    input.body.type,
    input.commandId,
    input.occurredAt,
    JSON.stringify(input.body.payload),
  );
  return {
    sequence: Number(r!.sequence),
    eventId: input.eventId,
    streamKind: stream.kind,
    streamId: stream.id,
    streamVersion: version,
    commandId: input.commandId,
    occurredAt: input.occurredAt,
    body: input.body,
  };
}
