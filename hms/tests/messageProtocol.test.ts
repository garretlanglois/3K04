/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * GitHub issues:
 *   #20 [HMS-FR-016] Validation of Incoming Messages
 *   #25 [INT-FR-001] Headers and Improper Header Formatting
 *   #26 [INT-FR-002] Message Delivery Acknowledgement
 *   #27 [INT-FR-003] Handling of Duplicate Messages
 *   #28 [INT-FR-004] Addresses for Routing Messages to Cabinets
 *   #46 [INT-NFR-001] Message Authentication
 *   #47 [INT-NFR-002] Message Encryption during Transmission
 *   #49 [INT-NFR-004] Compatibility of Versions
 *   #53 [HMS-SETUP] ZeroMQ messaging layer
 * Purpose: Verifies the HMS side of the ADC protocol (docs/adc-protocol.md)
 * through an encrypted ZeroMQ proxy: only registered, credentialed,
 * well-formed messages are stored; each gets an ACK or NACK addressed to
 * its sender; duplicates are stored once; protocol versions 1 and 2 are
 * accepted; and rejections are shown to users. Run with: npm test
 */

import type { Dealer } from "zeromq";
import { startHarness, type Harness } from "./support/adcHarness";

let h: Harness;
let status: typeof import("../lib/dashboard/systemStatus");
let config: typeof import("../conf/config").config;
let cabinets: typeof import("../lib/dashboard/cabinets");
let adc1: Dealer;
let adc2: Dealer;

beforeAll(async () => {
  h = await startHarness("protocol");
  status = await import("../lib/dashboard/systemStatus");
  ({ config } = await import("../conf/config"));
  cabinets = await import("../lib/dashboard/cabinets");
  await h.register("WARD-1", "ADC-1", "ADC-2");
  await h.db.run(
    "INSERT INTO medications (medication_id, name, max_dispense) VALUES ('MED-1', 'Morphine', 2)",
  );
  adc1 = await h.adc("ADC-1");
  adc2 = await h.adc("ADC-2");
});

afterAll(() => h?.stop());

// All stored operational data, to check a rejection changed nothing.
async function snapshot() {
  const tables = [
    "received_messages",
    "event_records",
    "alarms",
    "inventory",
    "cabinet_status",
  ];
  return Promise.all(tables.map((t) => h.db.all(`SELECT * FROM ${t}`)));
}

// Sends text and returns the HMS reply, which must be addressed to the
// sending ADC (INT-FR-004).
async function exchange(adc: Dealer, cabinetId: string, text: string) {
  await adc.send(text);
  const reply = await h.receive(adc);
  expect(reply.cabinet_id).toBe(cabinetId);
  return reply;
}

const event = (header: object = {}) =>
  h.message(
    "EVENT",
    {
      records: [
        {
          event_type: "DISPENSE_COMPLETED",
          medication_id: "MED-1",
          quantity: 2,
        },
      ],
    },
    header,
  );

test("100 fake messages without a registered sender's credentials are refused and change nothing", async () => {
  const intruder = await h.adc("ADC-9");
  const before = await snapshot();
  const fakes: [Dealer, string, string][] = [];
  for (let i = 0; i < 100; i++) {
    const type = ["EVENT", "ALARM", "HEARTBEAT", "STATUS"][i % 4];
    const payload =
      type === "ALARM"
        ? { alarm_id: `FAKE-${i}`, type: "TAMPER", severity: "CRITICAL" }
        : type === "STATUS"
          ? { mode: "NORMAL" }
          : type === "EVENT"
            ? { records: [{ event_type: "DISPENSE_COMPLETED" }] }
            : undefined;
    if (i < 40)
      fakes.push([
        adc1,
        "ADC-1",
        h.message(type, payload, { credential: "stolen?" }),
      ]);
    else if (i < 70)
      fakes.push([
        adc1,
        "ADC-1",
        h.message(type, payload, { credential: undefined }),
      ]);
    else fakes.push([intruder, "ADC-9", h.message(type, payload)]);
  }
  for (const [adc, id, text] of fakes) {
    const reply = await exchange(adc, id, text);
    expect(reply).toMatchObject({
      message_type: "NACK",
      payload: { error_code: "DATA_ERROR" },
    });
  }
  expect(await snapshot()).toEqual(before);
});

test("the proxy only talks to encrypted ADCs, and the HMS signs its replies", async () => {
  // The handshake never completes, so the send or the reply times out.
  const plain = await h.adc("ADC-2", false);
  plain.sendTimeout = 1000;
  plain.receiveTimeout = 1000;
  const attempt = plain.send(event()).then(() => plain.receive());
  await expect(attempt).rejects.toThrow();

  const reply = await exchange(adc2, "ADC-2", event());
  expect(reply).toMatchObject({
    message_type: "ACK",
    credential: config.hmsCredential,
  });
});

test("protocol versions 1 and 2 are both accepted; version 2 must name its cabinet; others are refused", async () => {
  await adc1.send(
    h.message("STATUS", { mode: "MAINTENANCE" }, { protocol_version: 1 }),
  );
  await adc2.send(
    h.message(
      "STATUS",
      { mode: "FAULT" },
      { protocol_version: 2, cabinet_id: "ADC-2" },
    ),
  );
  await h.waitFor(async () => {
    const list = (await cabinets.getCabinetOverview()).cabinets;
    return (
      list.find((c) => c.cabinetId === "ADC-1")?.mode === "MAINTENANCE" &&
      list.find((c) => c.cabinetId === "ADC-2")?.mode === "FAULT"
    );
  });

  for (const header of [
    { protocol_version: 2 },
    { protocol_version: 3, cabinet_id: "ADC-1" },
  ]) {
    const reply = await exchange(adc1, "ADC-1", event(header));
    expect(reply).toMatchObject({
      message_type: "NACK",
      payload: { error_code: "MALFORMED" },
    });
  }
});

test("missing fields and times over 1 minute ahead are refused, logged and shown to users; buffered or slightly-ahead times are accepted", async () => {
  const before = await snapshot();
  const missing = h.message("EVENT", { records: [{ quantity: 1 }] });
  expect(await exchange(adc1, "ADC-1", missing)).toMatchObject({
    message_type: "NACK",
    payload: { error_code: "MALFORMED" },
  });
  const ahead = event({ occurred_at: h.now() + 61 });
  expect(await exchange(adc1, "ADC-1", ahead)).toMatchObject({
    message_type: "NACK",
    payload: { error_code: "DATA_ERROR" },
  });
  expect(await snapshot()).toEqual(before);

  const { count, latest } = await status.getRecentRejections();
  expect(count).toBeGreaterThanOrEqual(102);
  expect(latest.map((r) => r.reason)).toEqual(
    expect.arrayContaining([
      "Its time is more than 60 seconds ahead of the HMS clock.",
      "the message wasn't in the agreed format",
    ]),
  );
  const logged = await h.db.get(
    "SELECT COUNT(*) AS n FROM user_action_logs WHERE action = 'DATA_ERROR'",
  );
  expect(logged.n).toBe(count);

  for (const occurredAt of [h.now() + 59, h.now() - 86400]) {
    const reply = await exchange(
      adc1,
      "ADC-1",
      event({ occurred_at: occurredAt }),
    );
    expect(reply.message_type).toBe("ACK");
  }
});

test("a missing or malformed header is answered with NACK and MALFORMED and changes nothing", async () => {
  const before = await snapshot();
  const bad = [
    "not json",
    "{}",
    JSON.stringify({ message_type: "EVENT", payload: { records: [] } }),
    event({ message_id: 42 }),
    event({ message_type: "WHATEVER" }),
  ];
  for (const text of bad) {
    expect(await exchange(adc1, "ADC-1", text)).toMatchObject({
      message_type: "NACK",
      payload: { error_code: "MALFORMED" },
    });
  }
  expect(await snapshot()).toEqual(before);
});

test("EVENT, INVENTORY, ALARM and SYNC_BATCH are acknowledged; one sent 3 times is stored once and all 3 are acknowledged", async () => {
  const count = async (table: string) =>
    (
      await h.db.get(
        `SELECT COUNT(*) AS n FROM ${table} WHERE cabinet_id = 'ADC-2'`,
      )
    ).n;
  const events = await count("event_records");
  const received = await count("received_messages");
  const messages = [
    event(),
    h.message("INVENTORY", {
      drawers: [{ drawer_id: "D1", medication_id: "MED-1", quantity: 7 }],
    }),
    h.message("ALARM", {
      alarm_id: "DUP-ALARM",
      type: "DRAWER_OPEN_TIMEOUT",
      severity: "WARNING",
    }),
    h.message("SYNC_BATCH", {
      batch_id: "DUP-BATCH",
      messages: [JSON.parse(event())],
    }),
  ];
  for (const text of messages) {
    for (let i = 0; i < 3; i++) {
      const reply = await exchange(adc2, "ADC-2", text);
      expect(reply).toMatchObject({
        message_type: "ACK",
        payload: { reply_to: JSON.parse(text).message_id },
      });
    }
  }
  // One dispense event plus one from the batch, and five stored messages
  // (the four sent and the one inside the batch), not three of each.
  expect(await count("event_records")).toBe(events + 2);
  expect(await count("received_messages")).toBe(received + 5);
});

test("a message naming another cabinet gets WRONG_CABINET, addressed back to its sender", async () => {
  const before = await snapshot();
  const reply = await exchange(adc1, "ADC-1", event({ cabinet_id: "ADC-2" }));
  expect(reply).toMatchObject({
    message_type: "NACK",
    payload: { error_code: "WRONG_CABINET" },
  });
  expect(await snapshot()).toEqual(before);
});

test("registered cabinets cannot introduce an unknown staff or medication ID in an event", async () => {
  const before = await snapshot();
  for (const reference of [
    { user_id: "UNKNOWN-STAFF" },
    { medication_id: "UNKNOWN-MED" },
  ]) {
    const message = h.message("EVENT", {
      records: [{ event_type: "DISPENSE_COMPLETED", ...reference }],
    });
    expect(await exchange(adc1, "ADC-1", message)).toMatchObject({
      message_type: "NACK",
      payload: {
        error_code: "DATA_ERROR",
        reply_to: JSON.parse(message).message_id,
      },
    });
  }
  expect(await snapshot()).toEqual(before);
});
