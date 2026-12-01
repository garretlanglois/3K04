// From hms/: ADC_PYTHON=../adc/.venv/bin/python npm test -- pythonAdcRecovery
import path from "node:path";
import { startHarness } from "./support/adcHarness";
import { copyPythonAdc, startPythonAdc } from "./support/pythonAdc";

(process.env.ADC_PYTHON ? test : test.skip)(
  "Python cabinet retains configuration offline and replays a committed batch after losing its ACK",
  async () => {
    const h = await startHarness("python-recovery");
    let adc: Awaited<ReturnType<typeof startPythonAdc>> | undefined;
    try {
      const { ensureSimulatorCatalog } =
        await import("../lib/adc/simulatorCatalog");
      const { createUser, login } = await import("../lib/accounts/auth");
      const { updateAccount } = await import("../lib/accounts/accounts");
      const { publishConfigs, queueConfigUpdates } =
        await import("../lib/adc/configSync");
      const { sendQueued } = await import("../lib/adc/adcLink");

      await ensureSimulatorCatalog(path.resolve("../adc/src/adc"));
      await h.register("WARD-1", "CAB1");
      const password = "Config-Delivery-2026!";
      await createUser({ username: "it.admin", role: "IT_ADMIN", password });
      const admin = await login("it.admin", password);
      if (!admin.ok) throw new Error("Test admin sign-in failed");
      const src = copyPythonAdc(h.db.config.filename);
      const credentials = { ADC_CAB1_CREDENTIAL: "test-key" };
      adc = await startPythonAdc(src, h.endpoint, credentials);
      await h.waitFor(() =>
        h.db.get(
          "SELECT 1 FROM cabinet_status WHERE cabinet_id='CAB1' AND connection_state='ONLINE'",
        ),
      );

      // Check the actual CONFIG_UPDATE receipts, including their exact versions.
      const deliverVersions = async (users: number, medications: number) => {
        await queueConfigUpdates(h.now());
        await sendQueued();
        await h.waitFor(async () => {
          const row = await h.db.get(
            `SELECT MAX(CASE WHEN v.config_type='AUTHORIZED_USERS' THEN v.version END) AS users,
                    MAX(CASE WHEN v.config_type='MEDICATIONS' THEN v.version END) AS medications
             FROM outbound_messages o
             JOIN configuration_versions v USING (config_id)
             WHERE o.cabinet_id='CAB1' AND o.status='ACKNOWLEDGED'`,
          );
          return row.users === users && row.medications === medications;
        });
      };
      await publishConfigs(admin.user);
      await deliverVersions(1, 1);
      const nurse = await createUser({
        username: "relief.nurse",
        role: "NURSE",
        badgeId: "RELIEF-BADGE",
        password,
      });
      await updateAccount(admin.user, "TEST-NURSE-001", {
        role: "NURSE",
        password: "",
        active: false,
      });
      await deliverVersions(2, 1);
      await h.db.run(
        "UPDATE medications SET name='Acetaminophen updated', max_dispense=1 WHERE medication_id='DEMO-ACET'",
      );
      await publishConfigs(admin.user);
      await deliverVersions(2, 2);
      const applied = {
        actor: nurse,
        revoked: true,
        overLimitDenied: true,
        medication: "Acetaminophen updated",
        limit: 1,
        stock: 40,
      };
      expect(await adc.action("check-configuration")).toEqual(applied);
      await adc.stop();

      // Boot with no peer at the endpoint and operate entirely from local state.
      adc = await startPythonAdc(src, "inproc://disconnected", credentials);
      expect(await adc.action("check-configuration")).toEqual(applied);
      const receipt = await adc.action("offline-dispense");
      const dispenses = () =>
        h.db.all(
          `SELECT user_id, medication_id, quantity, occurred_at FROM event_records
         WHERE cabinet_id='CAB1' AND event_type='DISPENSE_COMPLETED' AND json_extract(details_json, '$.transaction_id')=?`,
          receipt.transactionId,
        );
      expect(await dispenses()).toEqual([]);
      await adc.stop("SIGKILL");

      // Restore the network, but lose the return frame for any SYNC_BATCH ACK.
      const lastBatch = (
        await h.db.get("SELECT COALESCE(MAX(rowid),0) AS id FROM sync_batches")
      ).id;
      adc = await startPythonAdc(src, h.endpoint, credentials, true);
      const committed = await h.waitFor(() =>
        h.db.get(
          `SELECT r.message_id, r.payload_json FROM sync_batches b
         JOIN received_messages r ON b.batch_message_id=r.message_id
         WHERE b.cabinet_id='CAB1' AND b.rowid>? ORDER BY b.rowid LIMIT 1`,
          lastBatch,
        ),
      );
      await adc.stop("SIGKILL");
      await h.restartHms();
      await h.db.run(
        "ATTACH DATABASE ? AS adc_stock",
        path.resolve(src, "../data/inventory.sqlite3"),
      );
      expect(
        await h.db.all(
          "SELECT config_type, version FROM adc_stock.hms_config WHERE cabinet_id='CAB1' ORDER BY config_type",
        ),
      ).toEqual([
        { config_type: "AUTHORIZED_USERS", version: 2 },
        { config_type: "MEDICATIONS", version: 2 },
      ]);
      const pendingMembers = () =>
        h.db.get(
          `SELECT COUNT(*) AS n FROM adc_stock.hms_outbox WHERE cabinet_id='CAB1'
         AND message_id IN (SELECT value FROM json_each(?, '$.message_ids'))`,
          committed.payload_json,
        );
      expect((await pendingMembers()).n).toBeGreaterThan(0);
      adc = await startPythonAdc(src, h.endpoint, credentials);
      await h.waitFor(async () => (await pendingMembers()).n === 0, 15000);
      await h.waitFor(async () => (await dispenses()).length);
      expect(await dispenses()).toEqual([
        {
          user_id: nurse,
          medication_id: "DEMO-ACET",
          quantity: 1,
          occurred_at: receipt.at,
        },
      ]);
      expect(
        await h.waitFor(() =>
          h.db.get(
            "SELECT quantity FROM inventory WHERE cabinet_id='CAB1' AND medication_id='DEMO-ACET' AND quantity=39",
          ),
        ),
      ).toEqual({ quantity: 39 });
      // Retransmission reuses the same outer batch ID and member IDs.
      const copies = await h.db.all(
        `SELECT DISTINCT b.batch_message_id FROM sync_batches b
         JOIN received_messages r ON b.batch_message_id=r.message_id, json_each(r.payload_json, '$.message_ids') member
         WHERE member.value IN (SELECT value FROM json_each(?, '$.message_ids'))`,
        committed.payload_json,
      );
      expect(copies).toEqual([{ batch_message_id: committed.message_id }]);
    } finally {
      try {
        await adc?.stop();
      } finally {
        await h.stop();
      }
    }
  },
);
