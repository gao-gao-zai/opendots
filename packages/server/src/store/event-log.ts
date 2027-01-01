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
  /** Internal caller may reuse the JSON it is also passing to the projector.
   * Must serialize this exact body.payload after validation and redaction. */
  payloadJson?: string;
}

export function appendEvent(db: Db, input: AppendEventInput): StoredEvent {
  const stream = eventStream(input.body);
  // Read the current stream version inside the INSERT. The same covering
  // index and transaction decide it, without a separate JS/SQLite round trip
  // for every complete Agent snapshot in a large patrol.
  const r = db.get<{ sequence: number; stream_version: number }>(
    "INSERT INTO events (event_id, stream_kind, stream_id, stream_version, event_type, command_id, occurred_at, payload_json) " +
      "VALUES (?, ?, ?, (SELECT COALESCE(MAX(stream_version), 0) + 1 FROM events WHERE stream_kind=? AND stream_id=?), ?, ?, ?, ?) " +
      "RETURNING sequence, stream_version",
    input.eventId,
    stream.kind,
    stream.id,
    stream.kind,
    stream.id,
    input.body.type,
    input.commandId,
    input.occurredAt,
    input.payloadJson ?? JSON.stringify(input.body.payload),
  );
  return {
    sequence: Number(r!.sequence),
    eventId: input.eventId,
    streamKind: stream.kind,
    streamId: stream.id,
    streamVersion: Number(r!.stream_version),
    commandId: input.commandId,
    occurredAt: input.occurredAt,
    body: input.body,
  };
}
