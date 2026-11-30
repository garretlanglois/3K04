// From hms/: ADC_PYTHON=../adc/.venv/bin/python npm test -- pythonAdc
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, readFileSync } from "node:fs";
import path from "node:path";
import keys from "../zmq/curve-keys.json";
import { startHarness } from "./support/adcHarness";

const python = process.env.ADC_PYTHON;
(python ? test : test.skip)(
  "Python cabinets and HMS share reference IDs and authenticate each cabinet separately",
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
      } finally {
        adc.kill("SIGINT");
        await exited;
      }
    } finally {
      await h.stop();
    }
  },
);
