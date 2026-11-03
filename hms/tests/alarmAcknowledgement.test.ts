/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issues:
 *   #16 [HMS-FR-012] Acknowledgement of Alarms
 *   #17 [HMS-FR-013] Escalate Unacknowledged Alarms
 *   #41 [HMS-NFR-013] Alarms Unseen
 *   #66 [US-HMS-10] Track alarm acknowledgement
 * Purpose: Verifies that staff acknowledge alarms, that an alarm leaves
 * the active list only once it is both acknowledged and cleared, that
 * unacknowledged critical alarms are escalated to charge nurses, and that
 * 1000 alarms from 10 ADCs each appear exactly once. Run with: npm test
 */

import type { SessionUser } from "../lib/accounts/auth";
import { startHarness, type Harness } from "./support/adcHarness";

let h: Harness;
let alarms: typeof import("../lib/dashboard/alarms");
let ingest: typeof import("../lib/adc/adcIngest");
let nurse: SessionUser;
let chargeNurse: SessionUser;
let pharmTech: SessionUser;

beforeAll(async () => {
  h = await startHarness("alarms");
  alarms = await import("../lib/dashboard/alarms");
  ingest = await import("../lib/adc/adcIngest");
  const auth = await import("../lib/accounts/auth");
  const signIn = async (username: string, role: string) => {
    await auth.createUser({ username, password: "Alarm-Test-2026!", role });
    const result = await auth.login(username, "Alarm-Test-2026!");
    if (!result.ok) throw new Error(username);
    return result.user;
  };
  nurse = await signIn("test.nurse", "NURSE");
  chargeNurse = await signIn("test.chargenurse", "CHARGE_NURSE");
  pharmTech = await signIn("test.pharmtech", "PHARMACY_TECHNICIAN");
  await h.register("WARD-1", "ADC-1");
});

afterAll(() => h?.stop());

// The ADC raises, or clears, an alarm.
async function adcAlarm(alarmId: string, extra: object = {}, at = h.now()) {
  const raw = h.message(
    "ALARM",
    {
      alarm_id: alarmId,
      type: "DRAWER_OPEN_TIMEOUT",
      severity: "CRITICAL",
      ...extra,
    },
    { occurred_at: at },
  );
  expect((await ingest.ingestAdcMessage("ADC-1", raw, at)).kind).toBe("stored");
}

async function listed(alarmId: string) {
  return (await alarms.getActiveAlarms()).alarms.find(
    (a) => a.alarmId === alarmId,
  );
}

function lastLog(action: string, alarmId: string) {
  return h.db.get(
    `SELECT user_id, outcome, occurred_at FROM user_action_logs
     WHERE action = ? AND target_id = ? ORDER BY log_id DESC`,
    action,
    alarmId,
  );
}

test("a nurse acknowledges an alarm; it stays listed until the ADC clears it, then ALARM_CLOSED is logged", async () => {
  await adcAlarm("A1");
  await alarms.acknowledgeAlarm(nurse, "A1");
  expect(await listed("A1")).toMatchObject({
    acknowledgedBy: "test.nurse",
    clearedAt: null,
  });
  expect(await lastLog("ALARM_ACK", "A1")).toMatchObject({
    user_id: nurse.userId,
    outcome: "SUCCESS",
    occurred_at: expect.any(Number),
  });

  await adcAlarm("A1", { cleared_at: h.now() });
  expect(await listed("A1")).toBeUndefined();
  expect(await lastLog("ALARM_CLOSED", "A1")).toMatchObject({
    user_id: nurse.userId,
  });
});

test("an alarm cleared before anyone acknowledges it stays listed as resolved until acknowledged", async () => {
  await adcAlarm("A2", { severity: "WARNING" });
  await adcAlarm("A2", { severity: "WARNING", cleared_at: h.now() });
  expect(await listed("A2")).toMatchObject({
    clearedAt: expect.any(Number),
    acknowledgedAt: null,
  });

  await alarms.acknowledgeAlarm(chargeNurse, "A2");
  expect(await listed("A2")).toBeUndefined();
  expect(await lastLog("ALARM_CLOSED", "A2")).toMatchObject({
    user_id: chargeNurse.userId,
  });
});

test("a pharmacy technician can't acknowledge: refused, logged as ACCESS_DENIED, nothing changes", async () => {
  await adcAlarm("A3");
  await expect(alarms.acknowledgeAlarm(pharmTech, "A3")).rejects.toThrow(
    /^Access denied\./,
  );
  expect(await listed("A3")).toMatchObject({ acknowledgedAt: null });
  expect(await lastLog("ACCESS_DENIED", "A3")).toMatchObject({
    user_id: pharmTech.userId,
    outcome: "DENIED",
  });
});

test("a critical alarm unacknowledged for T_ESCALATE is escalated to charge nurses; one acknowledged at 45 s isn't", async () => {
  const t = h.now();
  await adcAlarm("E1", { raised_at: t }, t);
  await adcAlarm("E2", { raised_at: t }, t);
  await alarms.acknowledgeAlarm(nurse, "E2", t + 45);

  await alarms.escalateAlarms(t + 59);
  expect(await listed("E1")).toMatchObject({ escalatedAt: null });
  await alarms.escalateAlarms(t + 60);
  expect(await listed("E1")).toMatchObject({ escalatedAt: t + 60 });
  expect(await listed("E2")).toMatchObject({ escalatedAt: null });

  // Escalated alarms are put in front of charge nurses only.
  const list = (await alarms.getActiveAlarms()).alarms;
  const escalated = await alarms.escalatedFor(chargeNurse, list);
  expect(escalated.map((a) => a.alarmId)).toContain("E1");
  expect(escalated.map((a) => a.alarmId)).not.toContain("E2");
  await expect(alarms.escalatedFor(nurse, list)).rejects.toThrow(
    /^Access denied\./,
  );
});

test("1000 alarms from 10 ADCs each appear exactly once and leave only once acknowledged and cleared", async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `ADC-L${i}`);
  await h.register("WARD-L", ...ids);
  const sockets = await Promise.all(ids.map((id) => h.adc(id)));
  const alarm = (i: number, n: number, extra: object = {}) => ({
    alarm_id: `L${i}-${n}`,
    type: "TEST_ALARM",
    severity: ["CRITICAL", "WARNING", "INFO"][n % 3],
    ...extra,
  });

  // All 10 ADCs send 100 alarms each at once, with heartbeats, and resend
  // every tenth alarm as if its ACK was lost.
  await Promise.all(
    sockets.map(async (adc, i) => {
      for (let n = 0; n < 100; n++) {
        const raw = h.message("ALARM", alarm(i, n));
        await adc.send(h.message("HEARTBEAT"));
        await adc.send(raw);
        if (n % 10 === 0) await adc.send(raw);
      }
      for (let n = 0; n < 110; n++) {
        expect((await h.receive(adc)).message_type).toBe("ACK");
      }
    }),
  );
  const onWard = async () =>
    (await alarms.getActiveAlarms()).alarms
      .filter((a) => a.wardName === "WARD-L")
      .map((a) => a.alarmId);
  const all = await onWard();
  expect(all).toHaveLength(1000);
  expect(new Set(all).size).toBe(1000);

  // Acknowledge and clear each one, in random order.
  const steps = all.flatMap((id) => [
    { id, step: "ack" },
    { id, step: "clear" },
  ]);
  for (let i = steps.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [steps[i], steps[j]] = [steps[j], steps[i]];
  }
  const done = new Map<string, number>();
  for (const [k, { id, step }] of steps.entries()) {
    if (step === "ack") {
      await alarms.acknowledgeAlarm(nurse, id);
    } else {
      const [i, n] = id.slice(1).split("-").map(Number);
      await sockets[i].send(
        h.message("ALARM", alarm(i, n, { cleared_at: h.now() })),
      );
      expect((await h.receive(sockets[i])).message_type).toBe("ACK");
    }
    done.set(id, (done.get(id) ?? 0) + 1);
    // Every 100 steps: listed exactly while not both acknowledged and cleared.
    if (k % 100 === 99) {
      const expected = all.filter((a) => (done.get(a) ?? 0) < 2).sort();
      expect((await onWard()).sort()).toEqual(expected);
    }
  }
  expect(await onWard()).toEqual([]);
}, 120_000);
