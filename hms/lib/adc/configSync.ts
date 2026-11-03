/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Keeps every ADC's copy of the authorized users and medication
 * settings current (HMS-FR-014, HMS-FR-015, HMS-NFR-012). When an IT
 * Admin changes either, a new version is saved and a CONFIG_UPDATE is
 * queued for each ADC; adcLink sends it and resends it every T_ACK until
 * the ADC acknowledges, so an Offline ADC gets it when it reconnects. The
 * dashboard flags an ADC whose acknowledged version isn't the latest. An
 * ADC can also ask with CONFIG_REQUEST.
 */

import type { SessionUser } from "../accounts/auth";
import { requirePermission } from "../accounts/permissions";
import {
  acknowledgeOutbound,
  CONFIG_TYPES,
  findCabinet,
  insertConfigVersion,
  logAction,
  queueConfigUpdates,
  selectConfigPayloads,
  selectLatestConfigs,
  setCabinetConfigVersion,
  withTransaction,
} from "../db";
import {
  AdcAckMessage,
  ConfigRequestMessage,
  ErrorCode,
  nowSeconds,
} from "./adcProtocol";

export { queueConfigUpdates };

// Saves a new version of each configuration that changed, logged as
// CONFIG_CHANGE. ADCs are sent it on the next timer tick.
export async function publishConfigs(
  user: SessionUser,
  now: number = nowSeconds(),
): Promise<void> {
  await requirePermission(
    user,
    "DISTRIBUTE_CONFIG",
    { type: "CONFIGURATION" },
    now,
  );
  const payloads = await selectConfigPayloads();
  const latest = await selectLatestConfigs();
  await withTransaction(async (db) => {
    for (const type of CONFIG_TYPES) {
      const current = latest.find((v) => v.config_type === type);
      const payload_json = JSON.stringify(payloads[type]);
      if (current?.payload_json === payload_json) continue;
      const version = (current?.version ?? 0) + 1;
      await insertConfigVersion(
        db,
        { config_type: type, version, payload_json },
        user.userId,
        now,
      );
      await logAction(db, {
        userId: user.userId,
        action: "CONFIG_CHANGE",
        targetType: "CONFIGURATION",
        targetId: type,
        outcome: "SUCCESS",
        details: { config_type: type, version },
        now,
      });
    }
  });
}

// An ADC's ACK of an HMS message: for a CONFIG_UPDATE, it now holds that
// version.
export async function confirmDelivery(
  cabinetId: string,
  raw: string,
  now: number = nowSeconds(),
): Promise<void> {
  const ack = AdcAckMessage.safeParse(JSON.parse(raw));
  if (ack.success) {
    await acknowledgeOutbound(cabinetId, ack.data.payload.reply_to, now);
  }
}

// Answers a CONFIG_REQUEST (HMS-FR-015): an ACK if the ADC's version is
// current, a NACK if the request is invalid, or null when a newer version
// has been queued for it (the caller sends it straight away).
export async function answerConfigRequest(
  cabinetId: string,
  raw: string,
  now: number = nowSeconds(),
): Promise<{ type: "ACK" | "NACK"; payload: object } | null> {
  const parsed = ConfigRequestMessage.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    return {
      type: "NACK",
      payload: {
        error_code: ErrorCode.MALFORMED,
        error: "Invalid CONFIG_REQUEST.",
      },
    };
  }
  const { message_id, payload } = parsed.data;
  if (!(await findCabinet(cabinetId))?.is_active) {
    return {
      type: "NACK",
      payload: {
        reply_to: message_id,
        error_code: ErrorCode.DATA_ERROR,
        error: `Cabinet ${cabinetId} is not registered.`,
      },
    };
  }
  await setCabinetConfigVersion(
    cabinetId,
    payload.config_type,
    payload.version,
    now,
  );
  const latest = (await selectLatestConfigs()).find(
    (v) => v.config_type === payload.config_type,
  );
  if (!latest || payload.version >= latest.version) {
    return { type: "ACK", payload: { reply_to: message_id } };
  }
  await queueConfigUpdates(now);
  return null;
}
