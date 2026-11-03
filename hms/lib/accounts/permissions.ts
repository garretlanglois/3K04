/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Enforces role permissions (HMS-FR-008). Which roles may use each
 * function is set in conf/roles.ts. A refused attempt is logged as
 * ACCESS_DENIED and the user gets a plain access-denied message.
 */

import {
  FUNCTIONS,
  roleCan,
  roleName,
  type FunctionCode,
} from "../../conf/roles";
import { nowSeconds } from "../adc/adcProtocol";
import type { SessionUser } from "./auth";
import { logAction, withTransaction } from "../db";

// The user's role may not use the function they tried.
export class AccessDeniedError extends Error {}

// Returns if the user's role allows the function. Otherwise logs
// ACCESS_DENIED and throws AccessDeniedError.
export async function requirePermission(
  user: Pick<SessionUser, "userId" | "role">,
  fn: FunctionCode,
  target: { type: string; id?: string } = { type: "FUNCTION", id: fn },
  now: number = nowSeconds(),
): Promise<void> {
  if (roleCan(user.role, fn)) return;

  await withTransaction((db) =>
    logAction(db, {
      userId: user.userId,
      action: "ACCESS_DENIED",
      targetType: target.type,
      targetId: target.id?.trim().slice(0, 64) || undefined,
      outcome: "DENIED",
      details: { requested: fn },
      now,
    }),
  );
  throw new AccessDeniedError(accessDeniedMessage(user.role, fn));
}

export function accessDeniedMessage(role: string, fn: FunctionCode): string {
  const allowed = FUNCTIONS[fn].roles.map(roleName);
  const who =
    allowed.length === 1
      ? `a ${allowed[0]}`
      : `a user with one of these roles: ${allowed.join(", ")}`;
  return `Access denied. Your role (${roleName(role)}) can't use "${FUNCTIONS[fn].label}". Ask ${who}.`;
}
