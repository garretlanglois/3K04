// From hms/: ADC_PYTHON=../adc/.venv/bin/python npm test -- pythonAdc
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync } from "node:fs";
import path from "node:path";
import keys from "../zmq/curve-keys.json";
import { startHarness } from "./support/adcHarness";

const python = process.env.ADC_PYTHON;
(python ? test : test.skip)(
  "Python cabinets connect through CURVE and the HMS checks their individual credentials",
  async () => {
    const h = await startHarness("python-adc");
    try {
      await h.register("WARD", "CAB1", "CAB2", "CAB3");
      await h.db.run(
        "UPDATE cabinets SET credential_ref = cabinet_id || '-key'",
      );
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
      } finally {
        adc.kill("SIGINT");
        await exited;
      }
    } finally {
      await h.stop();
    }
  },
);
