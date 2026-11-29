/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issue: #23 [HMS-FR-019] Log Actions
 * Purpose: Verifies HMS-FR-019: "Given a session that performs each logged
 * action, the action log contains an entry for each action with every
 * field filled (user ID, action, target, timestamp)": logins and failed
 * logins, denied access, alarm acknowledgement, ADC registry edits, dose
 * schedule changes, configuration changes, reports and history queries.
 * Run with: npm test
 */

import { startHarness, type Harness } from "./support/adcHarness";

let h: Harness;

beforeAll(async () => {
  h = await startHarness("logs");
});

afterAll(() => h?.stop());

test("every logged action has the user, action, target and time", async () => {
  const auth = await import("../lib/accounts/auth");
  const accounts = await import("../lib/accounts/accounts");
  const registry = await import("../lib/adc/registry");
  const alarms = await import("../lib/dashboard/alarms");
  const doses = await import("../lib/doses/doseOrders");
  const reports = await import("../lib/history/reports");
  const history = await import("../lib/history/history");
  const ingest = await import("../lib/adc/adcIngest");

  const password = "Logs-Test-2026!";
  for (const [username, role] of [
    ["it.admin", "IT_ADMIN"],
    ["pharmacist", "PHARMACIST"],
    ["nurse", "NURSE"],
  ]) {
    await auth.createUser({ username, password, role });
  }
  const signIn = async (username: string) => {
    const result = await auth.login(username, password);
    if (!result.ok) throw new Error(username);
    return result.user;
  };
  const admin = await signIn("it.admin");
  const pharmacist = await signIn("pharmacist");
  const nurse = await signIn("nurse");
  await auth.login("nurse", "not the password");
  await h.db.run(
    "INSERT INTO medications (medication_id, name, max_dispense) VALUES ('MED-1', 'Morphine', 1)",
  );

  // One of each logged action.
  await registry.registerCabinet(admin, {
    cabinetId: "ADC-1",
    newWardName: "Ward 1",
  });
  const alarm = h.message("ALARM", {
    alarm_id: "LOG-ALARM",
    type: "TEST",
    severity: "INFO",
  });
  const credential = (
    await h.db.get(
      "SELECT credential_ref FROM cabinets WHERE cabinet_id = 'ADC-1'",
    )
  ).credential_ref;
  await ingest.ingestAdcMessage(
    "ADC-1",
    JSON.stringify({ ...JSON.parse(alarm), credential }),
  );
  await alarms.acknowledgeAlarm(nurse, "LOG-ALARM");
  await doses.createDoseOrder(pharmacist, {
    cabinetId: "ADC-1",
    medicationId: "MED-1",
    quantity: 1,
    scheduledAt: h.now() + 3600,
  });
  await expect(doses.changeDoseOrder(nurse, "ANY", null)).rejects.toThrow(
    /^Access denied\./,
  );
  const target = (await accounts.listAccounts()).find(
    (a) => a.username === "nurse",
  )!;
  await accounts.updateAccount(admin, target.userId, {
    role: "NURSE",
    password: "",
    active: true,
  });
  await reports.getInventoryReports(["ADC-1"], pharmacist.userId);
  await history.searchHistory(
    { from: h.now() - 3600, to: h.now() + 60 },
    { requestedBy: pharmacist.userId },
  );

  const logged = await h.db.all(
    "SELECT user_id, action, target_type, occurred_at FROM user_action_logs",
  );
  for (const action of [
    "LOGIN",
    "LOGIN_FAILED",
    "ACCESS_DENIED",
    "ALARM_ACK",
    "ADC_REGISTERED",
    "SCHEDULE_CHANGE",
    "CONFIG_CHANGE",
    "INVENTORY_REPORT",
    "HISTORY_QUERY",
  ]) {
    const entry = logged.find((l) => l.action === action);
    expect({ action, entry }).toEqual({
      action,
      entry: {
        user_id: expect.any(String),
        action,
        target_type: expect.any(String),
        occurred_at: expect.any(Number),
      },
    });
  }
});
