// From hms/: ADC_PYTHON=../adc/.venv/bin/python npm test -- pythonAdc
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync } from "node:fs";
import path from "node:path";
import keys from "../zmq/curve-keys.json";
import { startHarness } from "./support/adcHarness";

const python = process.env.ADC_PYTHON;
(python ? test : test.skip)(
  "HMS authenticates Python cabinets and records their dispenses, stock and alarm lifecycle",
  async () => {
    const h = await startHarness("python-adc");
    try {
      await h.register("WARD", "CAB1", "CAB2", "CAB3");
      await h.db.run(
        "UPDATE cabinets SET credential_ref = cabinet_id || '-key'",
      );
      await h.db.exec(`
        INSERT INTO roles (role_id, name) VALUES (1, 'NURSE'), (2, 'MAINTENANCE_TECHNICIAN');
        INSERT INTO users (user_id, username, password_hash, role_id, created_at, updated_at) VALUES
          ('TEST-NURSE-001', 'nurse', 'unused', 1, 0, 0),
          ('TEST-TECHNICIAN-001', 'tech', 'unused', 2, 0, 0);
        INSERT INTO medications (medication_id, name, max_dispense) VALUES
          ('DEMO-ACET', 'Acetaminophen', 5), ('DEMO-IBU', 'Ibuprofen', 4), ('DEMO-VITC', 'Vitamin C', 10);
      `);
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
          ADC_CAB1_CREDENTIAL: "CAB1-key",
          ADC_CAB2_CREDENTIAL: "CAB2-key",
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
