/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Validates messages received from ADCs and stores them. Each
 * message is stored in one transaction: received_messages, cabinet_status,
 * alarms, inventory, event_records and sync_batches are all updated, or
 * none are. Rejected messages are not stored and leave a DATA_ERROR log.
 */

import { Database } from "sqlite";
import { z } from "zod";
import {
  AdcMessage,
  ControlMessage,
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
import {
  clearConnectionAlarms,
  findActiveCabinet,
  findAlarmCabinet,
  findMessageSender,
  findUnknownIds,
  getDb,
  insertEventRecord,
  insertReceivedMessage,
  insertSyncBatch,
  logAction,
  logDataError,
  markCabinetOnline,
  setCabinetMode,
  syncBatchExists,
  syncLowStockAlarms,
  upsertAlarm,
  upsertInventory,
  withTransaction,
  type CabinetRef as Cabinet,
} from "../db";

export type IngestResult =
  // Stored for the first time, or already stored earlier so nothing changed
  // (INT-FR-003). reconnected: the ADC was Offline until this message.
  | { kind: "stored" | "duplicate"; message: AdcMessage; reconnected: boolean }
  // Invalid; nothing stored (HMS-FR-016).
  | {
      kind: "rejected";
      messageId: string | null;
      code: ErrorCode;
      error: string;
    }
  // A recognized type the HMS doesn't store, such as an ACK from the ADC.
  | { kind: "ignored"; message: ControlMessage };

class Rejection extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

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
  const messageId = readString(json, "message_id");
  try {
    if (messageType && UNSTORED_MESSAGE_TYPES.includes(messageType)) {
      const parsed = ControlMessage.safeParse(json);
      if (!parsed.success) {
        throw new Rejection(ErrorCode.MALFORMED, z.prettifyError(parsed.error));
      }
      validateHeader(cabinetId, parsed.data, receivedAt);
      const cabinet = await findActiveCabinet(await getDb(), cabinetId);
      const error = credentialError(cabinetId, cabinet, parsed.data);
      if (error) throw new Rejection(ErrorCode.DATA_ERROR, error);
      return { kind: "ignored", message: parsed.data };
    }
    const message = validate(cabinetId, json, receivedAt);
    const { stored, reconnected } = await withTransaction((db) =>
      storeMessage(db, cabinetId, message, receivedAt),
    );
    return { kind: stored ? "stored" : "duplicate", message, reconnected };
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

  for (const item of allMessages(message)) {
    validateHeader(cabinetId, item, receivedAt);
  }

  const patientField = findPatientField(message);
  if (patientField) {
    throw new Rejection(
      ErrorCode.DATA_ERROR,
      `Messages must not contain patient information (field "${patientField}").`,
    );
  }

  for (const time of payloadTimestamps(message)) {
    validateTime(time, receivedAt);
  }

  return message;
}

function validateHeader(
  cabinetId: string,
  item: AdcMessage | ControlMessage,
  receivedAt: number,
): void {
  if (!SUPPORTED_PROTOCOL_VERSIONS.includes(item.protocol_version)) {
    throw new Rejection(
      ErrorCode.MALFORMED,
      `Protocol version ${item.protocol_version} is not supported.`,
    );
  }
  if (item.protocol_version >= 2 && item.cabinet_id === undefined) {
    throw new Rejection(
      ErrorCode.MALFORMED,
      `Protocol version 2 messages must name their cabinet (${item.message_id}).`,
    );
  }
  if (item.cabinet_id !== undefined && item.cabinet_id !== cabinetId) {
    throw new Rejection(
      ErrorCode.WRONG_CABINET,
      `Message ${item.message_id} names cabinet ${item.cabinet_id} but was sent by ${cabinetId}.`,
    );
  }
  validateTime(item.occurred_at, receivedAt);
}

function validateTime(timestamp: number, receivedAt: number): void {
  if (timestamp > receivedAt + MAX_CLOCK_AHEAD_SECONDS) {
    throw new Rejection(
      ErrorCode.DATA_ERROR,
      `Its time is more than ${MAX_CLOCK_AHEAD_SECONDS} seconds ahead of the HMS clock.`,
    );
  }
}

// Stores the message. stored is false if it was already stored.
async function storeMessage(
  db: Database,
  cabinetId: string,
  message: AdcMessage,
  receivedAt: number,
): Promise<{ stored: boolean; reconnected: boolean }> {
  const cabinet = await findActiveCabinet(db, cabinetId);
  const error = credentialError(cabinetId, cabinet, message);
  if (error || !cabinet) throw new Rejection(ErrorCode.DATA_ERROR, error!);

  const duplicate = await isAlreadyStored(db, cabinet, message.message_id);

  // A duplicate still counts as hearing from the ADC. This runs first so
  // the cabinet_status row exists for the updates below.
  const silentSince = await markCabinetOnline(
    db,
    cabinet.cabinet_id,
    receivedAt,
  );
  if (silentSince !== null) {
    // Back from Offline (HMS-FR-007): clear its alarms, log the outage.
    await clearConnectionAlarms(
      db,
      cabinet.cabinet_id,
      cabinet.ward_id,
      receivedAt,
    );
    await logAction(db, {
      cabinetId: cabinet.cabinet_id,
      action: "RECONNECT",
      targetType: "CABINET",
      targetId: cabinet.cabinet_id,
      outcome: "SUCCESS",
      details: { outage_seconds: receivedAt - silentSince },
      now: receivedAt,
    });
  }
  const reconnected = silentSince !== null;
  if (duplicate) return { stored: false, reconnected };

  if (message.message_type === "SYNC_BATCH") {
    await storeSyncBatch(db, cabinet, message, receivedAt);
  } else {
    await storeSingle(db, cabinet, message, receivedAt);
  }
  return { stored: true, reconnected };
}

async function isAlreadyStored(
  db: Database,
  cabinet: Cabinet,
  messageId: string,
): Promise<boolean> {
  const sender = await findMessageSender(db, messageId);
  if (sender === undefined) return false;
  if (sender !== cabinet.cabinet_id) {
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

  if (await syncBatchExists(db, cabinet.cabinet_id, batch_id)) {
    throw new Rejection(
      ErrorCode.DATA_ERROR,
      `Batch ${batch_id} was already stored under another message ID.`,
    );
  }

  // The batch keeps only the IDs; each message is stored on its own row.
  await insertReceivedMessage(db, cabinet.cabinet_id, batch, receivedAt, {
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

  await insertSyncBatch(
    db,
    cabinet.cabinet_id,
    {
      batchId: batch_id,
      messageId: batch.message_id,
      messageCount: messages.length,
    },
    receivedAt,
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
    cabinet.cabinet_id,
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

async function storeStatus(
  db: Database,
  cabinet: Cabinet,
  message: Extract<SingleMessage, { message_type: "STATUS" }>,
): Promise<void> {
  // Health and maintenance details stay in received_messages.payload_json.
  // A buffered status older than the current one doesn't replace it.
  await setCabinetMode(
    db,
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
    await insertEventRecord(db, {
      messageId: message.message_id,
      recordIndex: index,
      cabinetId: cabinet.cabinet_id,
      wardId: cabinet.ward_id,
      userId: record.user_id ?? null,
      medicationId: record.medication_id ?? null,
      orderId: record.order_id ?? null,
      eventType: record.event_type,
      quantity: record.quantity ?? null,
      occurredAt: record.occurred_at ?? message.occurred_at,
      receivedAt,
      details: record.details ?? {},
    });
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

  for (const drawer of drawers) {
    await upsertInventory(db, {
      cabinetId: cabinet.cabinet_id,
      drawerId: drawer.drawer_id,
      medicationId: drawer.medication_id,
      quantity: drawer.quantity,
      observedAt: message.occurred_at,
      receivedAt,
      messageId: message.message_id,
    });
  }
  // Raise or clear LOW_STOCK from the new counts (HMS-FR-010).
  await syncLowStockAlarms(db, cabinet.cabinet_id, receivedAt);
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

  const owner = await findAlarmCabinet(db, alarm.alarm_id);
  if (owner !== undefined && owner !== cabinet.cabinet_id) {
    throw new Rejection(
      ErrorCode.DATA_ERROR,
      `Alarm ID ${alarm.alarm_id} belongs to another cabinet.`,
    );
  }

  await upsertAlarm(db, {
    alarmId: alarm.alarm_id,
    cabinetId: cabinet.cabinet_id,
    wardId: cabinet.ward_id,
    medicationId: alarm.medication_id ?? null,
    orderId: alarm.order_id ?? null,
    type: alarm.type,
    severity: alarm.severity,
    raisedAt: alarm.raised_at ?? message.occurred_at,
    receivedAt,
    clearedAt: alarm.cleared_at ?? null,
  });
}

// Rejects the message if it refers to an ID the HMS doesn't know, so the
// ADC gets a clear error instead of a foreign key failure.
async function requireKnown<K extends "user_id" | "medication_id" | "order_id">(
  db: Database,
  table: "users" | "medications" | "dose_orders",
  column: K,
  items: Partial<Record<K, string>>[],
  label: string,
): Promise<void> {
  const ids = [
    ...new Set(items.map((item) => item[column]).filter((v) => v)),
  ] as string[];
  const unknown = await findUnknownIds(db, table, column, ids);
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
  await logDataError(cabinetId, messageId, receivedAt, {
    cabinet_id: cabinetId,
    error_code: code,
    error,
  });
  return { kind: "rejected", messageId, code, error };
}

// Why the message can't be accepted from this sender, or null if it can:
// the cabinet must be registered and the message must carry its key
// (HMS-FR-016, INT-NFR-001).
function credentialError(
  cabinetId: string,
  cabinet: Cabinet | undefined,
  message: unknown,
): string | null {
  if (!cabinet) return `Cabinet ${cabinetId} is not registered.`;
  if (readString(message, "credential") !== cabinet.credential_ref) {
    return `The message doesn't carry ${cabinetId}'s credentials.`;
  }
  return null;
}

function allMessages(message: AdcMessage): (AdcMessage | SingleMessage)[] {
  return message.message_type === "SYNC_BATCH"
    ? [message, ...message.payload.messages]
    : [message];
}

function payloadTimestamps(message: AdcMessage): number[] {
  return allMessages(message).flatMap((item) => {
    const times: number[] = [];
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
