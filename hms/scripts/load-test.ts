/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Simulated ADCs for load testing (HMS-NFR-002, INT-NFR-003). Each
 * ADC connects encrypted, sends a HEARTBEAT every T_HB and a STATUS every
 * T_TELEM, and a burst of EVENTs every few minutes. Every EVENT's ACK is
 * timed, so the report gives messages lost and the 95th-percentile time to
 * an ACK (the one-way time is at most that).
 *
 * Usage (from the hms folder, with the HMS and proxy running):
 *   npm run load-test                       10 ADCs for 1 hour
 *   npm run load-test -- --adcs 10 --minutes 5
 * It registers ADCs LOAD-01... (key "load-key") in the database the HMS
 * uses (DB_FILE, default hms.db) if they aren't there yet. Exits 1 if any
 * message was lost, an ADC went Offline, or the 95th percentile is over 1 s.
 */

import { curveKeyPair, Dealer } from "zeromq";
import { T_HB_SECONDS, T_TELEM_SECONDS } from "../conf/constants";
import keys from "../zmq/curve-keys.json";

export type LoadOptions = {
  endpoint: string;
  cabinets: { id: string; credential: string }[];
  seconds: number;
  heartbeatMs: number;
  statusMs: number;
  burstMs: number;
  burstSize: number;
};

export type LoadResult = {
  eventsSent: number;
  acknowledged: number;
  lost: number;
  p95Ms: number;
  maxMs: number;
};

export async function runLoad(o: LoadOptions): Promise<LoadResult> {
  const sentAt = new Map<string, number>();
  const times: number[] = [];
  const timers: ReturnType<typeof setInterval>[] = [];
  let eventsSent = 0;
  let counter = 0;

  const adcs = o.cabinets.map(({ id, credential }) => {
    const { publicKey, secretKey } = curveKeyPair();
    const socket = new Dealer({
      routingId: id,
      linger: 0,
      curveServerKey: keys.serverPublicKey,
      curvePublicKey: publicKey,
      curveSecretKey: secretKey,
    });
    socket.connect(o.endpoint);
    // Time each EVENT's ACK.
    void (async () => {
      for await (const [frame] of socket) {
        const reply = JSON.parse(frame.toString());
        const started = sentAt.get(reply.payload?.reply_to);
        if (reply.message_type === "ACK" && started !== undefined) {
          times.push(performance.now() - started);
          sentAt.delete(reply.payload.reply_to);
        }
      }
    })().catch(() => {});
    // A socket sends one message at a time, so sends are queued.
    let last = Promise.resolve();
    const send = (type: string, payload?: object) => {
      const messageId = `${id}-${type}-${++counter}`;
      const text = JSON.stringify({
        message_id: messageId,
        message_type: type,
        protocol_version: 2,
        cabinet_id: id,
        occurred_at: Math.floor(Date.now() / 1000),
        credential,
        payload,
      });
      last = last.then(async () => {
        if (type === "EVENT") sentAt.set(messageId, performance.now());
        await socket.send(text);
      });
      return last;
    };
    return { socket, send };
  });

  for (const adc of adcs) {
    void adc.send("HEARTBEAT");
    timers.push(setInterval(() => void adc.send("HEARTBEAT"), o.heartbeatMs));
    timers.push(
      setInterval(
        () => void adc.send("STATUS", { mode: "NORMAL" }),
        o.statusMs,
      ),
    );
  }
  const burst = () => {
    for (const adc of adcs) {
      for (let i = 0; i < o.burstSize; i++) {
        eventsSent++;
        void adc.send("EVENT", {
          records: [{ event_type: "LOAD_TEST", details: { n: i } }],
        });
      }
    }
  };
  // One burst once the ADCs have connected, then one every burstMs.
  timers.push(setTimeout(burst, 1000), setInterval(burst, o.burstMs));

  await new Promise((resolve) => setTimeout(resolve, o.seconds * 1000));
  for (const timer of timers) clearInterval(timer);
  // Give the last ACKs time to arrive.
  const deadline = Date.now() + 5000;
  while (times.length < eventsSent && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  for (const adc of adcs) adc.socket.close();

  const sorted = [...times].sort((a, b) => a - b);
  return {
    eventsSent,
    acknowledged: times.length,
    lost: eventsSent - times.length,
    p95Ms: sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0,
    maxMs: sorted.at(-1) ?? 0,
  };
}

async function main(): Promise<number> {
  const { parseArgs } = await import("node:util");
  const { values } = parseArgs({
    options: {
      adcs: { type: "string", default: "10" },
      minutes: { type: "string", default: "60" },
      endpoint: { type: "string", default: "tcp://localhost:5555" },
    },
  });
  const ids = Array.from(
    { length: Number(values.adcs) },
    (_, i) => `LOAD-${String(i + 1).padStart(2, "0")}`,
  );

  // Register the load-test ADCs where the HMS will find them.
  const { open } = await import("sqlite");
  const sqlite3 = (await import("sqlite3")).default;
  const db = await open({
    filename: process.env.DB_FILE ?? "hms.db",
    driver: sqlite3.Database,
  });
  await db.run(
    "INSERT OR IGNORE INTO wards (ward_id, name) VALUES ('LOAD', 'Load test')",
  );
  for (const id of ids) {
    await db.run(
      `INSERT OR IGNORE INTO cabinets (cabinet_id, ward_id, registered_at, credential_ref)
       VALUES (?, 'LOAD', strftime('%s', 'now'), 'load-key')`,
      id,
    );
  }

  console.log(`Running ${ids.length} ADCs for ${values.minutes} minutes...`);
  const result = await runLoad({
    endpoint: values.endpoint,
    cabinets: ids.map((id) => ({ id, credential: "load-key" })),
    seconds: Number(values.minutes) * 60,
    heartbeatMs: T_HB_SECONDS * 1000,
    statusMs: T_TELEM_SECONDS * 1000,
    burstMs: 5 * 60_000,
    burstSize: 20,
  });
  const online = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM cabinet_status
     WHERE cabinet_id LIKE 'LOAD-%' AND connection_state = 'ONLINE'
       AND last_valid_message_at >= strftime('%s', 'now') - 30`,
  );
  await db.close();

  console.log(`Events sent:        ${result.eventsSent}`);
  console.log(`Acknowledged:       ${result.acknowledged}`);
  console.log(`Lost:               ${result.lost}`);
  console.log(`ADCs still Online:  ${online?.n} of ${ids.length}`);
  console.log(
    `ACK time, 95th pct: ${result.p95Ms.toFixed(0)} ms (max ${result.maxMs.toFixed(0)} ms)`,
  );
  const passed =
    result.lost === 0 && online?.n === ids.length && result.p95Ms <= 1000;
  console.log(passed ? "PASS" : "FAIL");
  return passed ? 0 : 1;
}

if (process.argv[1]?.endsWith("load-test.ts")) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
