/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issues:
 *   #12 [HMS-FR-008] Role-based Access
 *       https://github.com/garretlanglois/3K04/issues/12
 *   #63 [US-HMS-07] HMS enforces role based access control
 *       https://github.com/garretlanglois/3K04/issues/63
 * Purpose: Verifies the role permissions in conf/roles.ts, following the
 * HMS-FR-008 verification: "For each role that is available, a script will
 * attempt each possible function and ensure that the functions that can be
 * accomplished with each role match what is expected. Unallowed actions are
 * blocked with an access-denied message, and a log of ACCESS_DENIED is
 * created."
 *
 * Signs in one user per role and tries every function that is built. Fails
 * if a function is marked available in conf/roles.ts without an attempt
 * here, so the role help table can't drift from what the HMS enforces.
 * Uses a temporary database file. Run with: npm test
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "sqlite";
import type { SessionUser } from "../lib/accounts/auth";
import { FUNCTIONS, ROLES, roleCan, type FunctionCode } from "../conf/roles";

let tempDir: string;
let db: Database;
let closeDb: () => Promise<void>;
let closeHistoryDb: () => Promise<void>;
let users: Map<string, { user: SessionUser; cookie: string }>;

// How to attempt each built function as a user. Resolves to true if it
// was allowed, false if refused with an access-denied error.
type Attempt = (as: { user: SessionUser; cookie: string }) => Promise<boolean>;
let attempts: Record<string, Attempt>;

const now = Math.floor(Date.now() / 1000);

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), "hms-roles-test-"));
  process.env.DB_FILE = path.join(tempDir, "hms-roles-test.db");

  const dbModule = await import("../lib/db");
  const auth = await import("../lib/accounts/auth");
  const registry = await import("../lib/adc/registry");
  const accounts = await import("../lib/accounts/accounts");
  const alarms = await import("../lib/dashboard/alarms");
  const doses = await import("../lib/doses/doseOrders");
  const inventory = await import("../lib/dashboard/inventory");
  const configSync = await import("../lib/adc/configSync");
  const cabinets = await import("../lib/dashboard/cabinets");
  const { GET: historyGet } = await import("../app/api/history/route");
  const { GET: reportsGet } = await import("../app/api/reports/route");
  closeDb = dbModule.closeDb;
  closeHistoryDb = dbModule.closeHistoryDb;
  db = await dbModule.getDb();

  users = new Map();
  for (const role of ROLES) {
    const username = `test.${role.code.toLowerCase()}`;
    await auth.createUser({
      username,
      password: "Role-Test-Password-2026",
      role: role.code,
    });
    const result = await auth.login(username, "Role-Test-Password-2026");
    if (!result.ok) throw new Error(`Could not sign in ${username}`);
    users.set(role.code, {
      user: result.user,
      cookie: `hms_session=${result.token}`,
    });
  }

  // A ward and an alarm per attempt, for acknowledging.
  await db.run(
    "INSERT INTO wards (ward_id, name) VALUES ('ROLE-WARD', 'Role ward')",
  );
  // A cabinet and medication for dose orders.
  await db.run(
    `INSERT INTO cabinets (cabinet_id, ward_id, registered_at, credential_ref)
     VALUES ('ROLE-ADC', 'ROLE-WARD', ?, 'test-key')`,
    now,
  );
  await db.run(
    "INSERT INTO medications (medication_id, name, max_dispense) VALUES ('ROLE-MED', 'Role medication', 1)",
  );
  let alarmCount = 0;
  let registered = 0;
  let created = 0;
  attempts = {
    // Signed-in users of every role can read these; there's no gate beyond
    // signing in, so the attempt just has to work.
    VIEW_DASHBOARD: async () => {
      await cabinets.getCabinetOverview();
      return true;
    },
    VIEW_REGISTRY: async () => {
      await registry.getRegistry();
      return true;
    },
    SEARCH_HISTORY: ({ cookie }) =>
      callApi(
        historyGet,
        `/api/history?from=${now - 3600}&to=${now + 60}`,
        cookie,
      ),
    INVENTORY_REPORTS: ({ cookie }) =>
      callApi(reportsGet, "/api/reports?cabinets=ROLE-TEST-1", cookie),
    ACKNOWLEDGE_ALARMS: async ({ user }) => {
      const alarmId = `ROLE-ALARM-${++alarmCount}`;
      await db.run(
        `INSERT INTO alarms (alarm_id, ward_id, type, severity, raised_at, received_at)
         VALUES (?, 'ROLE-WARD', 'TEST', 'WARNING', ?, ?)`,
        alarmId,
        now,
        now,
      );
      try {
        await alarms.acknowledgeAlarm(user, alarmId);
        return true;
      } catch (err) {
        expect((err as Error).message).toMatch(/^Access denied\./);
        // The alarm is still unacknowledged.
        expect(
          await db.get(
            "SELECT acknowledged_at FROM alarms WHERE alarm_id = ?",
            alarmId,
          ),
        ).toEqual({ acknowledged_at: null });
        return false;
      }
    },
    // Charge nurses get escalated alarms put in front of them.
    RECEIVE_ESCALATIONS: ({ user }) =>
      alarms.escalatedFor(user, []).then(
        () => true,
        (err) => {
          expect(err.message).toMatch(/^Access denied\./);
          return false;
        },
      ),
    DISTRIBUTE_CONFIG: ({ user }) =>
      configSync.publishConfigs(user).then(() => true, refused),
    VIEW_INVENTORY: ({ user }) =>
      inventory.getRestockList(user).then(() => true, refused),
    VIEW_DOSE_ORDERS: ({ user }) =>
      doses.listDoseOrders(user).then(() => true, refused),
    MANAGE_DOSE_ORDERS: ({ user }) =>
      doses
        .createDoseOrder(user, {
          cabinetId: "ROLE-ADC",
          medicationId: "ROLE-MED",
          quantity: 1,
          scheduledAt: now + 3600,
        })
        .then(() => true, refused),
    MANAGE_ACCOUNTS: async ({ user }) => {
      const username = `role.created.${++created}`;
      try {
        await accounts.createAccount(
          user,
          username,
          "Role-Test-Password-2026",
          "NURSE",
        );
        return true;
      } catch (err) {
        expect((err as Error).message).toMatch(/^Access denied\./);
        // No account was created.
        expect(
          await db.get("SELECT 1 FROM users WHERE username = ?", username),
        ).toBeUndefined();
        return false;
      }
    },
    EDIT_REGISTRY: async ({ user }) => {
      const cabinetId = `ROLE-TEST-${++registered}`;
      try {
        await registry.registerCabinet(user, {
          cabinetId,
          newWardName: "Test Ward",
        });
        return true;
      } catch (err) {
        expect(err).toBeInstanceOf(registry.AccessDeniedError);
        // Nothing was registered.
        expect(
          await db.get(
            "SELECT 1 FROM cabinets WHERE cabinet_id = ?",
            cabinetId,
          ),
        ).toBeUndefined();
        return false;
      }
    },
  };
}, 60_000);

// For an attempt that was refused: checks it was an access-denied error.
function refused(err: Error): false {
  expect(err.message).toMatch(/^Access denied\./);
  return false;
}

// Calls an API route as a user: true if allowed, false if refused with an
// access-denied message.
async function callApi(
  get: (request: Request) => Promise<Response>,
  url: string,
  cookie: string,
): Promise<boolean> {
  const response = await get(
    new Request(`http://localhost${url}`, { headers: { cookie } }),
  );
  if (response.status === 200) return true;
  expect(response.status).toBe(403);
  expect((await response.json()).error).toMatch(/^Access denied\./);
  return false;
}

afterAll(async () => {
  await closeHistoryDb?.();
  await closeDb?.();
  rmSync(tempDir, { recursive: true, force: true });
});

const builtFunctions = (Object.keys(FUNCTIONS) as FunctionCode[]).filter(
  (code) => FUNCTIONS[code].available,
);

describe("#12 HMS-FR-008: each role can use exactly the functions in conf/roles.ts", () => {
  test("every built function has an attempt in this test", () => {
    expect(Object.keys(attempts).sort()).toEqual([...builtFunctions].sort());
  });

  test("every role in the function table is a real role", () => {
    const codes = ROLES.map((r) => r.code as string);
    for (const fn of Object.values(FUNCTIONS)) {
      for (const role of fn.roles) expect(codes).toContain(role);
    }
  });

  for (const role of ROLES) {
    test(`${role.name}: allowed and refused functions match the table`, async () => {
      const as = users.get(role.code)!;
      for (const fn of builtFunctions) {
        const before = await deniedCount(as.user.userId);
        const allowed = await attempts[fn](as);

        expect({ fn, allowed }).toEqual({
          fn,
          allowed: roleCan(role.code, fn),
        });
        // A refusal is logged as ACCESS_DENIED; an allowed attempt isn't.
        expect(await deniedCount(as.user.userId)).toBe(
          before + (allowed ? 0 : 1),
        );
      }
    });
  }

  test("ACCESS_DENIED entries record who, what was requested, and when", async () => {
    const nurse = users.get("NURSE")!.user;
    const entry = await db.get(
      `SELECT user_id, action, target_type, outcome, details_json, occurred_at
       FROM user_action_logs
       WHERE action = 'ACCESS_DENIED' AND user_id = ?
       ORDER BY log_id LIMIT 1`,
      nurse.userId,
    );
    expect(entry).toMatchObject({
      user_id: nurse.userId,
      action: "ACCESS_DENIED",
      outcome: "DENIED",
    });
    expect(JSON.parse(entry.details_json)).toHaveProperty("requested");
    expect(entry.occurred_at).toBeGreaterThanOrEqual(now - 5);
  });
});

async function deniedCount(userId: string): Promise<number> {
  const row = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM user_action_logs
     WHERE action = 'ACCESS_DENIED' AND user_id = ?`,
    userId,
  );
  return row!.count;
}
