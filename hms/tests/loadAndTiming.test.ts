/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issues:
 *   #15 [HMS-FR-011] Cabinet Status Dashboard
 *   #30 [HMS-NFR-002] Load of Multiple ADCs
 *   #34 [HMS-NFR-006] Time to Update Dashboard
 *   #48 [INT-NFR-003] Latency of Messages
 *   #56 [HMS-SETUP] Simulated ADC load generator
 *   #57 [US-HMS-01] View cabinet status
 * Purpose: Verifies the dashboard shows each ADC's fields and reflects a
 * change within T_DASH, and that 10 ADCs sending heartbeats, status and
 * event bursts lose nothing, stay Online and get ACKs within 1 s at the
 * 95th percentile. The load runs 10 times faster than real rates for 12 s;
 * npm run load-test runs the full hour against a running HMS.
 * Run with: npm test
 */

import { DASHBOARD_REFRESH_MS, T_DASH_SECONDS } from "../conf/constants";
import { runLoad } from "../scripts/load-test";
import { startHarness, type Harness } from "./support/adcHarness";

let h: Harness;
let cabinets: typeof import("../lib/dashboard/cabinets");

beforeAll(async () => {
  h = await startHarness("load");
  cabinets = await import("../lib/dashboard/cabinets");
});

afterAll(() => h?.stop());

const overview = async (id: string) =>
  (await cabinets.getCabinetOverview()).cabinets.find(
    (c) => c.cabinetId === id,
  );

test("every field shows, and 50 mode changes and alarms reach the dashboard within T_DASH", async () => {
  await h.register("WARD-T", "ADC-T1", "ADC-T2", "ADC-T3");
  const [modes, raiser] = [await h.adc("ADC-T1"), await h.adc("ADC-T2")];
  await (await h.adc("ADC-T3")).send(h.message("HEARTBEAT"));

  // The data the dashboard reads must change in time for its next reload.
  const budgetMs = T_DASH_SECONDS * 1000 - DASHBOARD_REFRESH_MS;
  let slowest = 0;
  for (let i = 0; i < 50; i++) {
    const started = performance.now();
    if (i % 2 === 0) {
      const mode = ["NORMAL", "MAINTENANCE"][(i / 2) % 2];
      await modes.send(h.message("STATUS", { mode }));
      await h.waitFor(async () => (await overview("ADC-T1"))?.mode === mode);
    } else {
      await raiser.send(
        h.message("ALARM", {
          alarm_id: `T-${i}`,
          type: "TEST",
          severity: "INFO",
        }),
      );
      await h.waitFor(
        async () => (await overview("ADC-T2"))?.activeAlarms === (i + 1) / 2,
      );
      await h.receive(raiser);
    }
    slowest = Math.max(slowest, performance.now() - started);
  }
  expect(slowest).toBeLessThan(budgetMs);

  expect(await overview("ADC-T3")).toEqual({
    cabinetId: "ADC-T3",
    wardId: "WARD-T",
    wardName: "WARD-T",
    connection: "ONLINE",
    mode: null,
    activeAlarms: 0,
    lastMessageAt: expect.any(Number),
    configCurrent: null,
  });
});

test("10 ADCs with heartbeats, status and event bursts lose nothing, stay Online, and get ACKs within 1 s (95th percentile)", async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `ADC-L${i + 1}`);
  await h.register("WARD-L", ...ids);
  const result = await runLoad({
    endpoint: h.endpoint,
    cabinets: ids.map((id) => ({ id, credential: "test-key" })),
    seconds: 12,
    heartbeatMs: 1000,
    statusMs: 1000,
    burstMs: 4000,
    burstSize: 20,
  });

  // At least two bursts of 20 from each ADC.
  expect(result.eventsSent).toBeGreaterThanOrEqual(2 * 10 * 20);
  expect(result.lost).toBe(0);
  expect(result.p95Ms).toBeLessThanOrEqual(1000);
  const stored = await h.db.get(
    "SELECT COUNT(*) AS n FROM event_records WHERE event_type = 'LOAD_TEST'",
  );
  expect(stored.n).toBe(result.eventsSent);
  for (const id of ids) expect((await overview(id))?.connection).toBe("ONLINE");
});
