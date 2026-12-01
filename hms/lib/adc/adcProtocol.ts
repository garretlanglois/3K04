/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Defines the ADC -> HMS message format: the common header, the
 * payload of each message type the HMS stores, and the error codes sent
 * back in a NACK. All timestamps are Unix time in seconds.
 */

import { z } from "zod";

// The protocol version the HMS sends, and the versions it accepts.
// Version 2 messages must name their cabinet in the header; version 1 may
// leave it out. Each side accepts the current and previous version
// (INT-NFR-004). See docs/adc-protocol.md.
export const PROTOCOL_VERSION = 2;
export const SUPPORTED_PROTOCOL_VERSIONS: readonly number[] = [1, 2];

// How far ahead of the HMS clock a message timestamp may be (HMS-FR-016).
// Older timestamps are allowed because buffered messages arrive late.
export const MAX_CLOCK_AHEAD_SECONDS = 60;

// Error codes sent in a NACK.
export const ErrorCode = {
  MALFORMED: "MALFORMED",
  WRONG_CABINET: "WRONG_CABINET",
  DATA_ERROR: "DATA_ERROR",
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

// Message types the HMS recognizes but does not store. ACK and NACK replies
// from an ADC need no answer. CONFIG_REQUEST is handled by HMS-FR-015.
export const UNSTORED_MESSAGE_TYPES: readonly string[] = [
  "ACK",
  "NACK",
  "CONFIG_REQUEST",
];

// Message types the HMS must acknowledge (INT-FR-002).
export const ACKNOWLEDGED_MESSAGE_TYPES: readonly string[] = [
  "EVENT",
  "INVENTORY",
  "ALARM",
  "SYNC_BATCH",
];

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

const id = z.string().trim().min(1).max(128);
const label = z.string().trim().min(1).max(64);
const timestamp = z.int().nonnegative();
const looseObject = z.record(z.string(), z.unknown());

// Fields every message starts with. cabinet_id is optional because the
// proxy already tells the HMS which ADC sent the message; when it is
// present it must match.
const header = {
  message_id: id,
  protocol_version: z.int().positive(),
  occurred_at: timestamp,
  cabinet_id: id.optional(),
  // The sender's registered key (INT-NFR-001). Checked for every message
  // from an ADC; not needed on messages inside a SYNC_BATCH.
  credential: z.string().max(256).optional(),
};

const HeartbeatMessage = z.strictObject({
  ...header,
  message_type: z.literal("HEARTBEAT"),
  payload: z.strictObject({}).optional(),
});

// Operational status, plus any health and maintenance details.
const StatusMessage = z.strictObject({
  ...header,
  message_type: z.literal("STATUS"),
  payload: z.strictObject({
    mode: label,
    health: looseObject.optional(),
    maintenance: looseObject.optional(),
  }),
});

const EventRecord = z.strictObject({
  event_type: label,
  // Defaults to the message's occurred_at.
  occurred_at: timestamp.optional(),
  user_id: id.optional(),
  medication_id: id.optional(),
  order_id: id.optional(),
  quantity: z.int().nonnegative().optional(),
  details: looseObject.optional(),
});
export type EventRecord = z.infer<typeof EventRecord>;

const EventMessage = z.strictObject({
  ...header,
  message_type: z.literal("EVENT"),
  payload: z.strictObject({
    records: z.array(EventRecord).min(1).max(1000),
  }),
});

const InventoryMessage = z.strictObject({
  ...header,
  message_type: z.literal("INVENTORY"),
  payload: z.strictObject({
    drawers: z
      .array(
        z.strictObject({
          drawer_id: id,
          medication_id: id,
          quantity: z.int().nonnegative(),
        }),
      )
      .min(1)
      .max(1000),
  }),
});

const AlarmMessage = z.strictObject({
  ...header,
  message_type: z.literal("ALARM"),
  payload: z.strictObject({
    alarm_id: id,
    // NETWORK_OUTAGE alarms are raised by the HMS for a whole ward.
    type: label.refine((type) => type !== "NETWORK_OUTAGE", {
      message: "NETWORK_OUTAGE alarms can only be raised by the HMS.",
    }),
    severity: z.enum(["INFO", "WARNING", "CRITICAL"]),
    medication_id: id.optional(),
    order_id: id.optional(),
    // Defaults to the message's occurred_at.
    raised_at: timestamp.optional(),
    // Set when the ADC reports the alarm condition has cleared.
    cleared_at: timestamp.optional(),
  }),
});

// A message that can be sent on its own or inside a SYNC_BATCH.
const SingleMessage = z.discriminatedUnion("message_type", [
  HeartbeatMessage,
  StatusMessage,
  EventMessage,
  InventoryMessage,
  AlarmMessage,
]);
export type SingleMessage = z.infer<typeof SingleMessage>;

// Messages an ADC buffered while offline, sent together on reconnect.
const SyncBatchMessage = z.strictObject({
  ...header,
  message_type: z.literal("SYNC_BATCH"),
  payload: z.strictObject({
    batch_id: id,
    messages: z.array(SingleMessage).min(1).max(5000),
  }),
});
export type SyncBatchMessage = z.infer<typeof SyncBatchMessage>;

export const AdcMessage = z.discriminatedUnion("message_type", [
  HeartbeatMessage,
  StatusMessage,
  EventMessage,
  InventoryMessage,
  AlarmMessage,
  SyncBatchMessage,
]);
export type AdcMessage = z.infer<typeof AdcMessage>;

// An ADC asking whether its copy of a configuration is current
// (HMS-FR-015), giving the version it holds (0 for none).
export const ConfigRequestMessage = z.strictObject({
  ...header,
  message_type: z.literal("CONFIG_REQUEST"),
  payload: z.strictObject({
    config_type: z.enum(["AUTHORIZED_USERS", "MEDICATIONS"]),
    version: z.int().nonnegative(),
  }),
});

// An ADC confirming it received one of the HMS's messages.
export const AdcAckMessage = z.strictObject({
  ...header,
  message_type: z.literal("ACK"),
  payload: z.strictObject({ reply_to: id }),
});

export const ControlMessage = z.discriminatedUnion("message_type", [
  ConfigRequestMessage,
  AdcAckMessage,
  z.strictObject({
    ...header,
    message_type: z.literal("NACK"),
    payload: z.strictObject({
      reply_to: id,
      error_code: z.enum(ErrorCode),
      error: z.string().trim().min(1),
    }),
  }),
]);
export type ControlMessage = z.infer<typeof ControlMessage>;

// Field names that suggest patient information (HMS-NFR-009).
const PATIENT_FIELD = /patient|health_?card|mrn|date_?of_?birth|^dob$/i;

// Returns the path of the first field that looks like patient
// information, or null if there is none.
export function findPatientField(value: unknown, path = ""): string | null {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findPatientField(item, `${path}[${index}]`);
      if (found) return found;
    }
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      const itemPath = path ? `${path}.${key}` : key;
      if (PATIENT_FIELD.test(key)) return itemPath;
      const found = findPatientField(item, itemPath);
      if (found) return found;
    }
  }
  return null;
}
