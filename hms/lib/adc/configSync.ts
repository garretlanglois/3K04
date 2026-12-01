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
  CONFIG_TYPES,
  insertConfigVersion,
  logAction,
  queueConfigUpdates,
  selectConfigPayloads,
  selectLatestConfigs,
  setCabinetConfigVersion,
  withTransaction,
} from "../db";
import { type ControlMessage, nowSeconds } from "./adcProtocol";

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
  await withTransaction(async (db) => {
    const payloads = await selectConfigPayloads();
    const latest = await selectLatestConfigs();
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

// A current ADC gets an ACK. An older one is queued the latest snapshot.
export async function answerConfigRequest(
  cabinetId: string,
  {
    message_id,
    payload,
  }: Extract<ControlMessage, { message_type: "CONFIG_REQUEST" }>,
  now: number = nowSeconds(),
): Promise<{ type: "ACK" | "NACK"; payload: object } | null> {
  await setCabinetConfigVersion(
    cabinetId,
    payload.config_type,
    payload.version,
    now,
  );
  const latest = (await selectLatestConfigs()).find(
    (v) => v.config_type === payload.config_type,
  );
  const version = latest?.version ?? 0;
  if (payload.version > version) {
    return {
      type: "NACK",
      payload: {
        reply_to: message_id,
        error_code: "DATA_ERROR",
        error:
          "The reported configuration version is newer than the HMS version.",
      },
    };
  }
  if (payload.version === version) {
    return { type: "ACK", payload: { reply_to: message_id } };
  }
  await queueConfigUpdates(now);
  return null;
}
