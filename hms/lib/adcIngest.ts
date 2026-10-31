/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Validates messages received from ADCs and stores them. Each
 * message is stored in one transaction: received_messages, cabinet_status,
 * alarms, inventory, event_records and sync_batches are all updated, or
 * none are. Rejected messages are not stored and leave a DATA_ERROR log.
 */

import { Database } from "sqlite";
import { z } from "zod";
import {
  AdcMessage,
  ErrorCode,
  EventRecord,
  MAX_CLOCK_AHEAD_SECONDS,
  SingleMessage,
  SUPPORTED_PROTOCOL_VERSIONS,
  SyncBatchMessage,
  UNSTORED_MESSAGE_TYPES,
  findPatientField,
  nowSeconds,
} from "./adcProtocol";
import { getDb, withTransaction } from "./db";

export type IngestResult =
  // Stored for the first time.
  | { kind: "stored"; message: AdcMessage }
  // Already stored earlier; nothing changed (INT-FR-003).
  | { kind: "duplicate"; message: AdcMessage }
  // Invalid; nothing stored (HMS-FR-016).
  | {
      kind: "rejected";
      messageId: string | null;
      code: ErrorCode;
      error: string;
    }
  // A recognized type the HMS doesn't store, such as an ACK from the ADC.
  | { kind: "ignored"; messageType: string };

class Rejection extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

type Cabinet = { cabinet_id: string; ward_id: string };

// Validates and stores one message from the ADC with this cabinet ID.
// raw is the message body as received.
export async function ingestAdcMessage(
  cabinetId: string,
  raw: string,
  receivedAt: number = nowSeconds(),
): Promise<IngestResult> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return reject(cabinetId, null, receivedAt, {
      code: ErrorCode.MALFORMED,
      error: "Message must be valid JSON.",
    });
  }

  const messageType = readString(json, "message_type");
  if (messageType && UNSTORED_MESSAGE_TYPES.includes(messageType)) {
    return { kind: "ignored", messageType };
  }

  const messageId = readString(json, "message_id");

  try {
    const message = validate(cabinetId, json, receivedAt);
    const stored = await withTransaction((db) =>
      storeMessage(db, cabinetId, message, receivedAt),
    );
    return { kind: stored ? "stored" : "duplicate", message };
  } catch (err) {
    if (!(err instanceof Rejection)) throw err;
    return reject(cabinetId, messageId, receivedAt, {
      code: err.code,
      error: err.message,
    });
  }
}

// Checks everything that doesn't need the database.
function validate(
  cabinetId: string,
  json: unknown,
  receivedAt: number,
): AdcMessage {
  const parsed = AdcMessage.safeParse(json);
  if (!parsed.success) {
    throw new Rejection(ErrorCode.MALFORMED, z.prettifyError(parsed.error));
  }
  const message = parsed.data;

  const all = allMessages(message);
  for (const item of all) {
    if (!SUPPORTED_PROTOCOL_VERSIONS.includes(item.protocol_version)) {
      throw new Rejection(
        ErrorCode.MALFORMED,
        `Protocol version ${item.protocol_version} is not supported.`,
      );
    }
    if (item.cabinet_id !== undefined && item.cabinet_id !== cabinetId) {
      throw new Rejection(
        ErrorCode.WRONG_CABINET,
        `Message ${item.message_id} names cabinet ${item.cabinet_id} but was sent by ${cabinetId}.`,
      );
    }
  }

  const patientField = findPatientField(message);
  if (patientField) {
    throw new Rejection(
      ErrorCode.DATA_ERROR,
      `Messages must not contain patient information (field "${patientField}").`,
    );
  }

  const latest = receivedAt + MAX_CLOCK_AHEAD_SECONDS;
  for (const time of allTimestamps(message)) {
    if (time > latest) {
      throw new Rejection(
        ErrorCode.DATA_ERROR,
        `Timestamp ${time} is more than ${MAX_CLOCK_AHEAD_SECONDS} seconds ahead of the HMS clock.`,
      );
    }
  }

  return message;
}

// Stores the message. Returns false if it was already stored.
async function storeMessage(
  db: Database,
  cabinetId: string,
  message: AdcMessage,
  receivedAt: number,
): Promise<boolean> {
  const cabinet = await db.get<Cabinet>(
    `SELECT cabinet_id, ward_id FROM cabinets
     WHERE cabinet_id = ? AND is_active = 1`,
    cabinetId,
  );
  if (!cabinet) {
    throw new Rejection(
      ErrorCode.DATA_ERROR,
      `Cabinet ${cabinetId} is not registered.`,
    );
  }

  const duplicate = await isAlreadyStored(db, cabinet, message.message_id);

  // A duplicate still counts as hearing from the ADC. This runs first so
  // the cabinet_status row exists for the updates below.
  await markOnline(db, cabinet, receivedAt);
  if (duplicate) return false;

  if (message.message_type === "SYNC_BATCH") {
    await storeSyncBatch(db, cabinet, message, receivedAt);
  } else {
    await storeSingle(db, cabinet, message, receivedAt);
  }
  return true;
}

async function isAlreadyStored(
  db: Database,
  cabinet: Cabinet,
  messageId: string,
): Promise<boolean> {
  const existing = await db.get<{ cabinet_id: string }>(
    "SELECT cabinet_id FROM received_messages WHERE message_id = ?",
    messageId,
  );
  if (!existing) return false;
  if (existing.cabinet_id !== cabinet.cabinet_id) {
    throw new Rejection(
      ErrorCode.DATA_ERROR,
      `Message ID ${messageId} was already used by another cabinet.`,
    );
  }
  return true;
}

async function storeSyncBatch(
  db: Database,
  cabinet: Cabinet,
  batch: SyncBatchMessage,
  receivedAt: number,
): Promise<void> {
  const { batch_id, messages } = batch.payload;

  const ids = new Set(messages.map((m) => m.message_id));
  if (ids.size !== messages.length || ids.has(batch.message_id)) {
    throw new Rejection(
      ErrorCode.DATA_ERROR,
      "Messages in a SYNC_BATCH must have unique message IDs.",
    );
  }

  const existingBatch = await db.get(
    "SELECT 1 FROM sync_batches WHERE cabinet_id = ? AND batch_id = ?",
    cabinet.cabinet_id,
    batch_id,
  );
  if (existingBatch) {
    throw new Rejection(
      ErrorCode.DATA_ERROR,
      `Batch ${batch_id} was already stored under another message ID.`,
    );
  }

  // The batch keeps only the IDs; each message is stored on its own row.
  await insertReceivedMessage(db, cabinet, batch, receivedAt, {
    batch_id,
    message_ids: messages.map((m) => m.message_id),
  });

  // Oldest first, so the latest status and inventory win.
  const ordered = [...messages].sort((a, b) => a.occurred_at - b.occurred_at);
  for (const message of ordered) {
    // A resent batch may hold messages that were already stored on their own.
    if (await isAlreadyStored(db, cabinet, message.message_id)) continue;
    await storeSingle(db, cabinet, message, receivedAt);
  }

  await db.run(
    `INSERT INTO sync_batches
       (cabinet_id, batch_id, batch_message_id, message_count, committed_at)
     VALUES (?, ?, ?, ?, ?)`,
    cabinet.cabinet_id,
    batch_id,
    batch.message_id,
    messages.length,
    receivedAt,
  );

  await db.run(
    "UPDATE cabinet_status SET sync_state = 'CURRENT' WHERE cabinet_id = ?",
    cabinet.cabinet_id,
  );
}

async function storeSingle(
  db: Database,
  cabinet: Cabinet,
  message: SingleMessage,
  receivedAt: number,
): Promise<void> {
  await insertReceivedMessage(
    db,
    cabinet,
    message,
    receivedAt,
    message.payload ?? {},
  );

  switch (message.message_type) {
    case "HEARTBEAT":
      // markOnline records it.
      return;
    case "STATUS":
      return storeStatus(db, cabinet, message);
    case "EVENT":
      return storeEvents(db, cabinet, message, receivedAt);
    case "INVENTORY":
      return storeInventory(db, cabinet, message, receivedAt);
    case "ALARM":
      return storeAlarm(db, cabinet, message, receivedAt);
  }
}

async function insertReceivedMessage(
  db: Database,
  cabinet: Cabinet,
  message: AdcMessage,
  receivedAt: number,
  payload: object,
): Promise<void> {
  await db.run(
    `INSERT INTO received_messages
       (message_id, cabinet_id, message_type, protocol_version,
        occurred_at, received_at, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    message.message_id,
    cabinet.cabinet_id,
    message.message_type,
    message.protocol_version,
    message.occurred_at,
    receivedAt,
    JSON.stringify(payload),
  );
}

// Records a valid message from the cabinet, which means it is Online.
async function markOnline(
  db: Database,
  cabinet: Cabinet,
  receivedAt: number,
): Promise<void> {
  await db.run(
    `INSERT INTO cabinet_status
       (cabinet_id, connection_state, last_valid_message_at, offline_since)
     VALUES (?, 'ONLINE', ?, NULL)
     ON CONFLICT (cabinet_id) DO UPDATE SET
       connection_state = 'ONLINE',
       last_valid_message_at = excluded.last_valid_message_at,
       offline_since = NULL`,
    cabinet.cabinet_id,
    receivedAt,
  );
}

async function storeStatus(
  db: Database,
  cabinet: Cabinet,
  message: Extract<SingleMessage, { message_type: "STATUS" }>,
): Promise<void> {
  // Health and maintenance details stay in received_messages.payload_json.
  // A buffered status older than the current one doesn't replace it.
  await db.run(
    `INSERT INTO cabinet_status (cabinet_id, mode, last_status_at)
     VALUES (?, ?, ?)
     ON CONFLICT (cabinet_id) DO UPDATE SET
       mode = excluded.mode,
       last_status_at = excluded.last_status_at
     WHERE cabinet_status.last_status_at IS NULL
        OR excluded.last_status_at >= cabinet_status.last_status_at`,
    cabinet.cabinet_id,
    message.payload.mode,
    message.occurred_at,
  );
}

async function storeEvents(
  db: Database,
  cabinet: Cabinet,
  message: Extract<SingleMessage, { message_type: "EVENT" }>,
  receivedAt: number,
): Promise<void> {
  const records = message.payload.records;
  await requireKnown(db, "users", "user_id", records, "user");
  await requireKnown(db, "medications", "medication_id", records, "medication");
  await requireKnown(db, "dose_orders", "order_id", records, "dose order");

  for (const [index, record] of records.entries()) {
    await db.run(
      `INSERT INTO event_records
         (message_id, record_index, cabinet_id, ward_id_at_event, user_id,
          medication_id, order_id, event_type, quantity, occurred_at,
          received_at, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      message.message_id,
      index,
      cabinet.cabinet_id,
      cabinet.ward_id,
      record.user_id ?? null,
      record.medication_id ?? null,
      record.order_id ?? null,
      record.event_type,
      record.quantity ?? null,
      record.occurred_at ?? message.occurred_at,
      receivedAt,
      JSON.stringify(record.details ?? {}),
    );
  }
}

async function storeInventory(
  db: Database,
  cabinet: Cabinet,
  message: Extract<SingleMessage, { message_type: "INVENTORY" }>,
  receivedAt: number,
): Promise<void> {
  const drawers = message.payload.drawers;
  await requireKnown(db, "medications", "medication_id", drawers, "medication");

  // A buffered count older than the current one doesn't replace it.
  for (const drawer of drawers) {
    await db.run(
      `INSERT INTO inventory
         (cabinet_id, drawer_id, medication_id, quantity, observed_at,
          received_at, source_message_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (cabinet_id, drawer_id, medication_id) DO UPDATE SET
         quantity = excluded.quantity,
         observed_at = excluded.observed_at,
         received_at = excluded.received_at,
         source_message_id = excluded.source_message_id
       WHERE excluded.observed_at >= inventory.observed_at`,
      cabinet.cabinet_id,
      drawer.drawer_id,
      drawer.medication_id,
      drawer.quantity,
      message.occurred_at,
      receivedAt,
      message.message_id,
    );
  }
}

async function storeAlarm(
  db: Database,
  cabinet: Cabinet,
  message: Extract<SingleMessage, { message_type: "ALARM" }>,
  receivedAt: number,
): Promise<void> {
  const alarm = message.payload;
  await requireKnown(db, "medications", "medication_id", [alarm], "medication");
  await requireKnown(db, "dose_orders", "order_id", [alarm], "dose order");

  const existing = await db.get<{ cabinet_id: string | null }>(
    "SELECT cabinet_id FROM alarms WHERE alarm_id = ?",
    alarm.alarm_id,
  );
  if (existing && existing.cabinet_id !== cabinet.cabinet_id) {
    throw new Rejection(
      ErrorCode.DATA_ERROR,
      `Alarm ID ${alarm.alarm_id} belongs to another cabinet.`,
    );
  }

  // A repeat of a known alarm can only report that it has cleared.
  await db.run(
    `INSERT INTO alarms
       (alarm_id, cabinet_id, ward_id, medication_id, order_id, type,
        severity, raised_at, received_at, cleared_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (alarm_id) DO UPDATE SET
       cleared_at = COALESCE(alarms.cleared_at, excluded.cleared_at)`,
    alarm.alarm_id,
    cabinet.cabinet_id,
    cabinet.ward_id,
    alarm.medication_id ?? null,
    alarm.order_id ?? null,
    alarm.type,
    alarm.severity,
    alarm.raised_at ?? message.occurred_at,
    receivedAt,
    alarm.cleared_at ?? null,
  );
}

// Rejects the message if it refers to an ID the HMS doesn't know, so the
// ADC gets a clear error instead of a foreign key failure.
async function requireKnown<K extends string>(
  db: Database,
  table: string,
  column: K,
  items: Partial<Record<K, string>>[],
  label: string,
): Promise<void> {
  const ids = [
    ...new Set(items.map((item) => item[column]).filter((v) => v)),
  ] as string[];
  if (ids.length === 0) return;

  const placeholders = ids.map(() => "?").join(", ");
  const rows = await db.all<Record<K, string>[]>(
    `SELECT ${column} FROM ${table} WHERE ${column} IN (${placeholders})`,
    ...ids,
  );
  const known = new Set(rows.map((row) => row[column]));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new Rejection(
      ErrorCode.DATA_ERROR,
      `Unknown ${label} ID: ${unknown.join(", ")}.`,
    );
  }
}

// Records the rejection as a DATA_ERROR log (HMS-FR-016) and returns it.
// The message body is not logged, so nothing it carries is kept.
async function reject(
  cabinetId: string,
  messageId: string | null,
  receivedAt: number,
  { code, error }: { code: ErrorCode; error: string },
): Promise<IngestResult> {
  const db = await getDb();
  await db.run(
    `INSERT INTO user_action_logs
       (user_id, cabinet_id, action, target_type, target_id, occurred_at,
        outcome, details_json)
     VALUES (
       NULL,
       (SELECT cabinet_id FROM cabinets WHERE cabinet_id = ?),
       'DATA_ERROR', 'ADC_MESSAGE', ?, ?, 'FAILED', ?
     )`,
    cabinetId,
    messageId,
    receivedAt,
    JSON.stringify({ cabinet_id: cabinetId, error_code: code, error }),
  );
  return { kind: "rejected", messageId, code, error };
}

function allMessages(message: AdcMessage): (AdcMessage | SingleMessage)[] {
  return message.message_type === "SYNC_BATCH"
    ? [message, ...message.payload.messages]
    : [message];
}

function allTimestamps(message: AdcMessage): number[] {
  return allMessages(message).flatMap((item) => {
    const times = [item.occurred_at];
    if (item.message_type === "EVENT") {
      const records: EventRecord[] = item.payload.records;
      for (const record of records) {
        if (record.occurred_at !== undefined) times.push(record.occurred_at);
      }
    }
    if (item.message_type === "ALARM") {
      const { raised_at, cleared_at } = item.payload;
      if (raised_at !== undefined) times.push(raised_at);
      if (cleared_at !== undefined) times.push(cleared_at);
    }
    return times;
  });
}

function readString(value: unknown, key: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : null;
}
