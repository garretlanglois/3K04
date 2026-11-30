import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "sqlite";

const source = path.resolve("../adc/src/adc");
let temporary: string;
let db: Database;
let ensureSimulatorCatalog: typeof import("../lib/adc/simulatorCatalog").ensureSimulatorCatalog;
let closeDb: typeof import("../lib/db").closeDb;

beforeEach(async () => {
  jest.resetModules();
  temporary = mkdtempSync(path.join(tmpdir(), "hms-simulator-catalog-"));
  process.env.DB_FILE = path.join(temporary, "hms.db");
  const database = await import("../lib/db");
  closeDb = database.closeDb;
  db = await database.getDb();
  ({ ensureSimulatorCatalog } = await import("../lib/adc/simulatorCatalog"));
});

afterEach(async () => {
  await closeDb();
  rmSync(temporary, { recursive: true, force: true });
});

test("restarting the simulator preserves staff, medication settings and cabinet enrollment", async () => {
  expect(await ensureSimulatorCatalog(source)).toEqual([
    "CAB1",
    "CAB2",
    "CAB3",
  ]);
  expect(
    await db.all(`
        SELECT u.user_id, u.badge_id, u.is_active, r.name AS role
        FROM users u JOIN roles r USING (role_id)
        WHERE u.user_id IN ('TEST-TECHNICIAN-001', 'TEST-NURSE-003')
        ORDER BY u.user_id
      `),
  ).toEqual([
    {
      user_id: "TEST-NURSE-003",
      badge_id: "TEST-NURSE-003",
      is_active: 0,
      role: "NURSE",
    },
    {
      user_id: "TEST-TECHNICIAN-001",
      badge_id: "TEST-TECHNICIAN-001",
      is_active: 1,
      role: "MAINTENANCE_TECHNICIAN",
    },
  ]);
  // A project operator can manage a known medication or staff reference between runs.
  expect(
    (
      await db.run(
        "UPDATE medications SET par_min = 12, max_dispense = 3 WHERE medication_id = 'DEMO-IBU'",
      )
    ).changes,
  ).toBe(1);
  expect(
    (
      await db.run(
        "UPDATE users SET is_active = 0, username = 'former.nurse' WHERE user_id = 'TEST-NURSE-001'",
      )
    ).changes,
  ).toBe(1);
  const staff = () => db.all("SELECT * FROM users ORDER BY user_id");
  const medications = () =>
    db.all("SELECT * FROM medications ORDER BY medication_id");
  const originalStaff = await staff();
  const originalMedications = await medications();

  await ensureSimulatorCatalog(source);
  expect(await staff()).toEqual(originalStaff);
  expect(await medications()).toEqual(originalMedications);
  // The reference catalog does not register cabinets or issue keys.
  expect(await db.all("SELECT cabinet_id FROM cabinets")).toEqual([]);
});

test("a badge already assigned to another HMS user rolls back the whole catalog import", async () => {
  const { createUser } = await import("../lib/accounts/auth");
  const badgeId = "TEST-PHARMACIST-001";
  const userId = await createUser({
    username: "local.pharmacist",
    role: "PHARMACIST",
    password: "Test-Password-2026",
    badgeId,
  });
  await expect(ensureSimulatorCatalog(source)).rejects.toThrow(badgeId);
  expect(await db.all("SELECT user_id, badge_id FROM users")).toEqual([
    { user_id: userId, badge_id: badgeId },
  ]);
  expect(await db.all("SELECT medication_id FROM medications")).toEqual([]);
});
