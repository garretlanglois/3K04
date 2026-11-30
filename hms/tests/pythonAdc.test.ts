// From hms/: ADC_PYTHON=../adc/.venv/bin/python npm test -- pythonAdc
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, readFileSync } from "node:fs";
import path from "node:path";
import keys from "../zmq/curve-keys.json";
import { startHarness } from "./support/adcHarness";

const python = process.env.ADC_PYTHON;
(python ? test : test.skip)(
  "Registered Python cabinets share HMS IDs and report dispenses, inventory and alarm clearance",
  async () => {
    const h = await startHarness("python-adc");
    try {
      const { ensureSimulatorCatalog } =
        await import("../lib/adc/simulatorCatalog");
      const { createUser, login } = await import("../lib/accounts/auth");
      const { registerCabinet } = await import("../lib/adc/registry");
      const cabinetIds = await ensureSimulatorCatalog(
        path.resolve("../adc/src/adc"),
      );
      const admin = {
        username: "it.admin",
        password: "Test-Password-2026",
        role: "IT_ADMIN",
      };
      await createUser(admin);
      const session = await login(admin.username, admin.password);
      if (!session.ok) throw new Error("Test admin sign-in failed");
      const credentials: Record<string, string> = {};
      for (const cabinetId of cabinetIds) {
        credentials[`ADC_${cabinetId}_CREDENTIAL`] = await registerCabinet(
          session.user,
          { cabinetId, newWardName: "Test ward" },
        );
      }
      // The ADC stores logs and databases beside its source. Run an isolated copy.
      const src = path.join(path.dirname(h.db.config.filename), "src");
      cpSync(path.resolve("../adc/src/adc"), path.join(src, "adc"), {
        recursive: true,
        filter: (file) =>
          !["logs", "__pycache__"].includes(path.basename(file)),
      });
      const action = (name: string) =>
        JSON.parse(
          execFileSync(
            python!,
            [
              "tests/support/pythonAdcAction.py",
              name,
              path.resolve(src, "../data"),
            ],
            { env: { ...process.env, PYTHONPATH: src }, encoding: "utf8" },
          ),
        );
      const adc = spawn(python!, ["-m", "adc"], {
        env: {
          ...process.env,
          PYTHONPATH: src,
          ADC_HMS_URL: "",
          ADC_ZMQ_ENDPOINT: h.endpoint,
          ADC_ZMQ_SERVER_KEY: keys.serverPublicKey,
          ...credentials,
          ADC_CAB3_CREDENTIAL: "incorrect-key",
        },
        stdio: ["ignore", "ignore", "inherit"],
      });
      await once(adc, "spawn");
      const exited = once(adc, "close");
      try {
        await h.waitFor(() =>
          h.db.get(
            `SELECT 1 FROM user_action_logs WHERE action = 'DATA_ERROR' AND cabinet_id = 'CAB3'
             AND json_extract(details_json, '$.error') LIKE '%credentials%'`,
          ),
        );
        const online = () =>
          h.db.all(
            "SELECT cabinet_id FROM cabinet_status WHERE connection_state = 'ONLINE' ORDER BY cabinet_id",
          );
        await h.waitFor(async () => (await online()).length >= 2);
        expect(await online()).toEqual([
          { cabinet_id: "CAB1" },
          { cabinet_id: "CAB2" },
        ]);
        // Compare the running ADC's actual local stock with HMS registration and medications.
        await h.db.run(
          "ATTACH DATABASE ? AS adc_stock",
          path.resolve(src, "../data/inventory.sqlite3"),
        );
        const alignedStock = await h.db.all(`
          SELECT i.cabinet_id, i.medication_id FROM adc_stock.inventory i
          JOIN cabinets c ON i.cabinet_id = c.cabinet_id
          JOIN medications m ON i.medication_id = m.medication_id
          ORDER BY i.cabinet_id, i.medication_id
        `);
        expect(alignedStock).toEqual(
          ["CAB1", "CAB2", "CAB3"].flatMap((cabinet_id) =>
            ["DEMO-ACET", "DEMO-IBU", "DEMO-VITC"].map((medication_id) => ({
              cabinet_id,
              medication_id,
            })),
          ),
        );
        const {
          users_by_role,
        }: { users_by_role: Record<string, { user_id: string }[]> } =
          JSON.parse(
            readFileSync(
              path.join(src, "adc", "authorization_users.json"),
              "utf8",
            ),
          );
        const staffIds = Object.values(users_by_role)
          .flat()
          .map((person) => person.user_id)
          .sort();
        const storedStaff = await h.db.all(
          "SELECT user_id FROM users WHERE badge_id IS NOT NULL ORDER BY user_id",
        );
        expect(storedStaff.map((person) => person.user_id)).toEqual(staffIds);

        const stock = (cabinet: string) =>
          h.db.get(
            "SELECT drawer_id, quantity FROM inventory WHERE cabinet_id = ? AND medication_id = 'DEMO-ACET'",
            cabinet,
          );
        await h.waitFor(async () => (await stock("CAB1"))?.quantity === 40);
        const { dispensedAt, alarmId, raisedAt } = action("dispense-and-raise");
        const alarm = () =>
          h.db.get(
            "SELECT cabinet_id, type, severity, raised_at, cleared_at FROM alarms WHERE alarm_id = ?",
            alarmId,
          );
        expect(await h.waitFor(alarm)).toEqual({
          cabinet_id: "CAB1",
          type: "DRAWER_OPEN_TIMEOUT",
          severity: "WARNING",
          raised_at: raisedAt,
          cleared_at: null,
        });
        await h.waitFor(async () => (await stock("CAB1"))?.quantity === 38);
        expect(await stock("CAB1")).toEqual({
          drawer_id: "DRAWER-1",
          quantity: 38,
        });
        expect(await stock("CAB2")).toEqual({
          drawer_id: "DRAWER-1",
          quantity: 40,
        });
        const dispenses = () =>
          h.db.all(
            "SELECT cabinet_id, user_id, medication_id, quantity, occurred_at FROM event_records WHERE event_type = 'DISPENSE_COMPLETED'",
          );
        await h.waitFor(async () => (await dispenses()).length);
        expect(await dispenses()).toEqual([
          {
            cabinet_id: "CAB1",
            user_id: "TEST-NURSE-001",
            medication_id: "DEMO-ACET",
            quantity: 2,
            occurred_at: dispensedAt,
          },
        ]);
        const { clearedAt } = action("clear");
        await h.waitFor(async () => (await alarm())?.cleared_at === clearedAt);
        expect((await alarm()).raised_at).toBe(raisedAt);
        const messages = await h.db.all(
          `SELECT json_extract(payload_json, '$.cleared_at') AS cleared_at FROM received_messages WHERE
           message_type = 'ALARM' AND json_extract(payload_json, '$.alarm_id') = ? ORDER BY rowid`,
          alarmId,
        );
        expect(messages).toEqual([
          { cleared_at: null },
          { cleared_at: clearedAt },
        ]);
      } finally {
        adc.kill("SIGINT");
        await exited;
      }
    } finally {
      await h.stop();
    }
  },
);
