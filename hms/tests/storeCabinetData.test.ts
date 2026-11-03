/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issue: #7 [HMS-FR-003] Store Cabinet Data
 *   https://github.com/garretlanglois/3K04/issues/7
 * Purpose: Verifies HMS-FR-003. A fake ADC sends sample STATUS, HEARTBEAT,
 * EVENT, INVENTORY, ALARM and SYNC_BATCH messages through the ZeroMQ proxy
 * to the HMS, and the test checks that every field was stored correctly
 * in the central database.
 *
 * Verification from the issue: "Given an ADC sending operational status,
 * alarms, or health data, when received by the HMS, then all fields are
 * accurately stored in the central database."
 *
 * The test starts its own proxy (the same setup as zmq/proxy.mts) on free
 * local ports and uses a temporary database file, so it doesn't need the
 * dev server or proxy running. Run with: npm test
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "sqlite";
import { Dealer, Proxy, Router } from "zeromq";

const CABINET_ID = "ADC-T1";
const WARD_ID = "WARD-1";
const USER_ID = "USER-1";
const ORDER_ID = "ORDER-1";
const MED_A = "MED-A";
const MED_B = "MED-B";

// How long to wait for the HMS to reply or store a message.
const WAIT_MS = 5000;

type Reply = {
  message_id: string;
  message_type: string;
  protocol_version: number;
  cabinet_id: string;
  occurred_at: number;
  payload: { reply_to: string | null; error_code?: string; error?: string };
};

let tempDir: string;
let proxy: Proxy;
let proxyRun: Promise<void>;
let adc: Dealer;
let db: Database;
let stopAdcLink: () => Promise<void>;
let closeDb: () => Promise<void>;

// Unix seconds, a little in the past like a real ADC clock reading.
const now = () => Math.floor(Date.now() / 1000);
let counter = 0;
const nextId = (prefix: string) => `${prefix}-${++counter}`;

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(tmpdir(), "hms-test-"));

  // Proxy: ADCs connect to the ROUTER, the HMS connects to the DEALER.
  const router = new Router();
  router.handover = true;
  proxy = new Proxy(router, new Dealer());
  await proxy.frontEnd.bind("tcp://127.0.0.1:*");
  await proxy.backEnd.bind("tcp://127.0.0.1:*");
  proxyRun = proxy.run();

  // config.ts reads these when the HMS modules are first imported.
  process.env.DB_FILE = path.join(tempDir, "hms-test.db");
  process.env.ZMQ_PROXY_ENDPOINT = proxy.backEnd.lastEndpoint!;

  const dbModule = await import("../lib/db");
  const linkModule = await import("../lib/adc/adcLink");
  closeDb = dbModule.closeDb;
  stopAdcLink = linkModule.stopAdcLink;

  db = await dbModule.getDb();
  await seedRegistry(db);
  linkModule.startAdcLink();

  // The fake ADC; its routing ID is its cabinet ID.
  adc = new Dealer({
    routingId: CABINET_ID,
    receiveTimeout: WAIT_MS,
    sendTimeout: WAIT_MS,
    linger: 0,
  });
  adc.connect(proxy.frontEnd.lastEndpoint!);
});

afterAll(async () => {
  adc?.close();
  await stopAdcLink?.();
  proxy?.terminate();
  await proxyRun;
  await closeDb?.();
  rmSync(tempDir, { recursive: true, force: true });
});

// Data the HMS must already know about: the ward, the cabinet, a user,
// medications and a dose order.
async function seedRegistry(db: Database): Promise<void> {
  const t = now() - 3600;
  await db.run(
    "INSERT INTO wards (ward_id, name) VALUES (?, ?)",
    WARD_ID,
    "Ward 1",
  );
  await db.run("INSERT INTO roles (role_id, name) VALUES (1, 'NURSE')");
  await db.run(
    `INSERT INTO users (user_id, username, password_hash, role_id, created_at, updated_at)
     VALUES (?, 'nurse1', 'not-a-real-hash', 1, ?, ?)`,
    USER_ID,
    t,
    t,
  );
  await db.run(
    `INSERT INTO cabinets (cabinet_id, ward_id, registered_at, credential_ref)
     VALUES (?, ?, ?, 'test-key')`,
    CABINET_ID,
    WARD_ID,
    t,
  );
  await db.run(
    `INSERT INTO medications (medication_id, name, max_dispense)
     VALUES (?, 'Morphine 10mg', 4), (?, 'Fentanyl 50mcg', 2)`,
    MED_A,
    MED_B,
  );
  await db.run(
    `INSERT INTO dose_orders (order_id, medication_id, quantity, scheduled_at,
       ward_id, cabinet_id, created_by, created_at, updated_at)
     VALUES (?, ?, 2, ?, ?, ?, ?, ?, ?)`,
    ORDER_ID,
    MED_A,
    t,
    WARD_ID,
    CABINET_ID,
    USER_ID,
    t,
    t,
  );
}

// Sends a message from the fake ADC and returns when it arrives at the proxy.
async function send(message: object): Promise<void> {
  await adc.send(JSON.stringify(message));
}

// Sends a message the HMS must answer and returns the reply.
async function sendAndReceive(message: object): Promise<Reply> {
  await send(message);
  const [frame] = await adc.receive();
  return JSON.parse(frame.toString()) as Reply;
}

// Waits until query returns a row. HEARTBEAT and STATUS get no reply, so
// this is how the test knows they were stored.
async function waitForRow<T>(sql: string, ...params: unknown[]): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const row = await db.get<T>(sql, ...params);
    if (row) return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`No row within ${WAIT_MS}ms for: ${sql}`);
}

function header(type: string, occurredAt: number) {
  return {
    message_id: nextId(type),
    message_type: type,
    protocol_version: 1,
    credential: "test-key",
    cabinet_id: CABINET_ID,
    occurred_at: occurredAt,
  };
}

function expectAck(reply: Reply, messageId: string, extra: object = {}): void {
  expect(reply).toEqual({
    message_id: expect.any(String),
    message_type: "ACK",
    protocol_version: 2,
    // The HMS signs its messages too (INT-NFR-001).
    credential: expect.any(String),
    cabinet_id: CABINET_ID,
    occurred_at: expect.any(Number),
    payload: { reply_to: messageId, ...extra },
  });
}

// Checks the received_messages row that every stored message gets.
async function expectReceivedMessage(
  message: { message_id: string; message_type: string; occurred_at: number },
  payload: object,
  sentAfter: number,
): Promise<void> {
  const row = await db.get(
    "SELECT * FROM received_messages WHERE message_id = ?",
    message.message_id,
  );
  expect(row).toEqual({
    message_id: message.message_id,
    cabinet_id: CABINET_ID,
    message_type: message.message_type,
    protocol_version: 1,
    occurred_at: message.occurred_at,
    received_at: expect.any(Number),
    payload_json: expect.any(String),
  });
  expect(JSON.parse(row.payload_json)).toEqual(payload);
  expect(row.received_at).toBeGreaterThanOrEqual(sentAfter);
  expect(row.received_at).toBeLessThanOrEqual(now());
}

describe("HMS-FR-003: ADC data sent through ZeroMQ is stored accurately", () => {
  test("STATUS stores operational status, health and maintenance data", async () => {
    const sentAfter = now();
    const payload = {
      mode: "NORMAL",
      health: { cpu_temp_c: 48.5, storage_free_mb: 1024, faults: [] },
      maintenance: { last_service_at: sentAfter - 86400, next_due_days: 30 },
    };
    const message = { ...header("STATUS", sentAfter - 5), payload };

    await send(message);
    await waitForRow(
      "SELECT 1 FROM received_messages WHERE message_id = ?",
      message.message_id,
    );

    // Health and maintenance details are kept in full in payload_json.
    await expectReceivedMessage(message, payload, sentAfter);

    const status = await db.get(
      "SELECT * FROM cabinet_status WHERE cabinet_id = ?",
      CABINET_ID,
    );
    expect(status).toEqual({
      cabinet_id: CABINET_ID,
      connection_state: "ONLINE",
      mode: "NORMAL",
      last_valid_message_at: expect.any(Number),
      last_status_at: message.occurred_at,
      offline_since: null,
      sync_state: "UNKNOWN",
    });
    expect(status.last_valid_message_at).toBeGreaterThanOrEqual(sentAfter);
  });

  test("HEARTBEAT is stored and updates the last valid message time", async () => {
    const sentAfter = now();
    const message = header("HEARTBEAT", sentAfter);

    await send(message);
    await waitForRow(
      "SELECT 1 FROM received_messages WHERE message_id = ?",
      message.message_id,
    );

    await expectReceivedMessage(message, {}, sentAfter);
    const status = await db.get(
      "SELECT connection_state, last_valid_message_at FROM cabinet_status WHERE cabinet_id = ?",
      CABINET_ID,
    );
    expect(status.connection_state).toBe("ONLINE");
    expect(status.last_valid_message_at).toBeGreaterThanOrEqual(sentAfter);
  });

  test("EVENT stores every field of every record", async () => {
    const sentAfter = now();
    const payload = {
      records: [
        {
          event_type: "DISPENSE",
          occurred_at: sentAfter - 30,
          user_id: USER_ID,
          medication_id: MED_A,
          order_id: ORDER_ID,
          quantity: 2,
          details: { drawer_id: "D1", witness_user_id: USER_ID },
        },
        // No occurred_at, so it takes the message's; no optional IDs.
        { event_type: "DRAWER_CLOSED" },
      ],
    };
    const message = { ...header("EVENT", sentAfter - 10), payload };

    expectAck(await sendAndReceive(message), message.message_id);
    await expectReceivedMessage(message, payload, sentAfter);

    const rows = await db.all(
      "SELECT * FROM event_records WHERE message_id = ? ORDER BY record_index",
      message.message_id,
    );
    expect(rows).toEqual([
      {
        event_id: expect.any(Number),
        message_id: message.message_id,
        record_index: 0,
        cabinet_id: CABINET_ID,
        ward_id_at_event: WARD_ID,
        user_id: USER_ID,
        medication_id: MED_A,
        order_id: ORDER_ID,
        event_type: "DISPENSE",
        quantity: 2,
        occurred_at: sentAfter - 30,
        received_at: expect.any(Number),
        details_json: JSON.stringify(payload.records[0].details),
      },
      {
        event_id: expect.any(Number),
        message_id: message.message_id,
        record_index: 1,
        cabinet_id: CABINET_ID,
        ward_id_at_event: WARD_ID,
        user_id: null,
        medication_id: null,
        order_id: null,
        event_type: "DRAWER_CLOSED",
        quantity: null,
        occurred_at: message.occurred_at,
        received_at: expect.any(Number),
        details_json: "{}",
      },
    ]);
    for (const row of rows) {
      expect(row.received_at).toBeGreaterThanOrEqual(sentAfter);
    }
  });

  test("INVENTORY stores every drawer count", async () => {
    const sentAfter = now();
    const payload = {
      drawers: [
        { drawer_id: "D1", medication_id: MED_A, quantity: 12 },
        { drawer_id: "D2", medication_id: MED_B, quantity: 0 },
      ],
    };
    const message = { ...header("INVENTORY", sentAfter - 3), payload };

    expectAck(await sendAndReceive(message), message.message_id);
    await expectReceivedMessage(message, payload, sentAfter);

    const rows = await db.all(
      "SELECT * FROM inventory WHERE cabinet_id = ? ORDER BY drawer_id",
      CABINET_ID,
    );
    expect(rows).toEqual(
      payload.drawers.map((drawer) => ({
        cabinet_id: CABINET_ID,
        drawer_id: drawer.drawer_id,
        medication_id: drawer.medication_id,
        quantity: drawer.quantity,
        observed_at: message.occurred_at,
        received_at: expect.any(Number),
        source_message_id: message.message_id,
      })),
    );
  });

  test("ALARM stores every field, and a later message records it cleared", async () => {
    const sentAfter = now();
    const payload = {
      alarm_id: "ALARM-1",
      type: "LOW_STOCK",
      severity: "WARNING",
      medication_id: MED_B,
      order_id: ORDER_ID,
      raised_at: sentAfter - 20,
    };
    const message = { ...header("ALARM", sentAfter - 15), payload };

    expectAck(await sendAndReceive(message), message.message_id);
    await expectReceivedMessage(message, payload, sentAfter);

    const alarm = await db.get(
      "SELECT * FROM alarms WHERE alarm_id = ?",
      payload.alarm_id,
    );
    expect(alarm).toEqual({
      alarm_id: payload.alarm_id,
      cabinet_id: CABINET_ID,
      ward_id: WARD_ID,
      medication_id: MED_B,
      order_id: ORDER_ID,
      type: "LOW_STOCK",
      severity: "WARNING",
      raised_at: payload.raised_at,
      received_at: expect.any(Number),
      acknowledged_by: null,
      acknowledged_at: null,
      cleared_at: null,
      escalated_at: null,
      superseded_by_alarm_id: null,
    });

    const cleared = {
      ...header("ALARM", sentAfter - 1),
      payload: { ...payload, cleared_at: sentAfter - 2 },
    };
    expectAck(await sendAndReceive(cleared), cleared.message_id);

    const after = await db.get(
      "SELECT * FROM alarms WHERE alarm_id = ?",
      payload.alarm_id,
    );
    // Only cleared_at changes; the original raise stays as it was.
    expect(after).toEqual({ ...alarm, cleared_at: sentAfter - 2 });
  });

  test("SYNC_BATCH stores every buffered message and the batch record", async () => {
    const sentAfter = now();
    const offlineAt = sentAfter - 600;
    const event = {
      ...header("EVENT", offlineAt + 10),
      payload: {
        records: [
          {
            event_type: "DISPENSE",
            user_id: USER_ID,
            medication_id: MED_A,
            quantity: 1,
          },
        ],
      },
    };
    const inventory = {
      ...header("INVENTORY", offlineAt + 20),
      payload: {
        drawers: [{ drawer_id: "D3", medication_id: MED_A, quantity: 7 }],
      },
    };
    const status = {
      ...header("STATUS", offlineAt + 30),
      payload: { mode: "OFFLINE_BUFFERING" },
    };
    const batchPayload = {
      batch_id: "BATCH-1",
      messages: [status, event, inventory],
    };
    const batch = { ...header("SYNC_BATCH", sentAfter), payload: batchPayload };

    // The ACK names the batch (HMS-FR-015).
    expectAck(await sendAndReceive(batch), batch.message_id, {
      batch_id: "BATCH-1",
    });

    // The batch row keeps the IDs; each buffered message has its own row.
    await expectReceivedMessage(
      batch,
      {
        batch_id: "BATCH-1",
        message_ids: [
          status.message_id,
          event.message_id,
          inventory.message_id,
        ],
      },
      sentAfter,
    );
    await expectReceivedMessage(event, event.payload, sentAfter);
    await expectReceivedMessage(inventory, inventory.payload, sentAfter);
    await expectReceivedMessage(status, status.payload, sentAfter);

    expect(
      await db.get(
        "SELECT * FROM sync_batches WHERE batch_id = ?",
        batchPayload.batch_id,
      ),
    ).toEqual({
      cabinet_id: CABINET_ID,
      batch_id: "BATCH-1",
      batch_message_id: batch.message_id,
      message_count: 3,
      committed_at: expect.any(Number),
    });

    // Buffered events keep the time they happened on the ADC.
    expect(
      await db.get(
        "SELECT event_type, user_id, medication_id, quantity, occurred_at FROM event_records WHERE message_id = ?",
        event.message_id,
      ),
    ).toEqual({
      event_type: "DISPENSE",
      user_id: USER_ID,
      medication_id: MED_A,
      quantity: 1,
      occurred_at: event.occurred_at,
    });

    expect(
      await db.get(
        "SELECT quantity, observed_at, source_message_id FROM inventory WHERE cabinet_id = ? AND drawer_id = 'D3'",
        CABINET_ID,
      ),
    ).toEqual({
      quantity: 7,
      observed_at: inventory.occurred_at,
      source_message_id: inventory.message_id,
    });

    // The buffered status is older than the current one, so it doesn't
    // replace it; the cabinet is now in sync.
    expect(
      await db.get(
        "SELECT mode, sync_state FROM cabinet_status WHERE cabinet_id = ?",
        CABINET_ID,
      ),
    ).toEqual({ mode: "NORMAL", sync_state: "CURRENT" });
  });

  test("a resent message is acknowledged but stored only once", async () => {
    const message = {
      ...header("EVENT", now()),
      payload: {
        records: [
          { event_type: "DISPENSE", medication_id: MED_A, quantity: 2 },
        ],
      },
    };

    expectAck(await sendAndReceive(message), message.message_id);
    expectAck(await sendAndReceive(message), message.message_id);

    const { count } = await db.get(
      "SELECT COUNT(*) AS count FROM event_records WHERE message_id = ?",
      message.message_id,
    );
    expect(count).toBe(1);
  });
});
