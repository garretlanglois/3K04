/**
 * Author: Garret Langlois
 * Last modified: 2026-11-04
 * Purpose: Keeps the demo ADCs Online. The dashboard shows an ADC as
 * Offline once it misses N_MISS heartbeats, so this acts as each Online
 * cabinet from scripts/seed-demo-db.ts and sends a HEARTBEAT every T_HB
 * through the proxy. Stop it (Ctrl+C) to watch them go Offline.
 *
 * In this terminal (or the `npm run demo` terminal), try:
 *   dispense ADC-ICU-01  report one completed dispense in History
 *   drop ADC-ICU-01      stop its heartbeats; it shows Offline after ~30 s
 *   restore ADC-ICU-01   start them again; it shows Online straight away
 *   fault ADC-ICU-01     send a critical DRAWER_OPEN_TIMEOUT alarm from it
 *   doorajar ADC-ICU-01  send a DOOR_AJAR warning from it
 *   tamper ADC-ICU-01    send a critical TAMPER alarm from it
 *   badlogins ADC-ICU-01 send three failed badge scans and a
 *                        REPEATED_FAILED_LOGIN warning from it
 *   lowstock ADC-ICU-01  report a low count, so the HMS raises LOW_STOCK
 *   restock ADC-ICU-01   refill its low drawers, clearing LOW_STOCK
 *   misseddose ADC-ICU-01  add an overdue dose order for it to the
 *                        database, so the HMS raises MISSED_DOSE
 *   clear ADC-ICU-01     report every alarm sent from it here as cleared
 *   blackout             drop every ADC to trigger the network alarm
 *   restore all          start every dropped ADC sending again
 *   list                 show which ADCs are sending
 *
 * lowstock, restock and misseddose read the HMS database (DB_FILE, as
 * set by npm run demo) to find the cabinet's drawers; misseddose also
 * writes the dose order there, as if a pharmacist had scheduled it.
 *
 * Usage: npm run demo-heartbeats
 *   --cabinets  comma-separated cabinet IDs (default: the Online demo ADCs)
 *   --interval  seconds between heartbeats (default 10, the T_HB)
 *   --endpoint  proxy ROUTER address (default tcp://localhost:5555)
 */

import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { open, type Database } from "sqlite";
import sqlite3 from "sqlite3";
import { curveKeyPair, Dealer } from "zeromq";
import keys from "../zmq/curve-keys.json" with { type: "json" };

// The cabinets the seed script leaves Online. ADC-4B-02 (Offline) and
// ADC-SURG-02 (data error) are left out on purpose.
const DEMO_ONLINE_CABINETS = [
  "ADC-ICU-01",
  "ADC-ICU-02",
  "ADC-ED-01",
  "ADC-ED-02",
  "ADC-4B-01",
  "ADC-SURG-01",
  "ADC-ONC-02",
];

const { values } = parseArgs({
  options: {
    cabinets: { type: "string", default: DEMO_ONLINE_CABINETS.join(",") },
    interval: { type: "string", default: "10" },
    endpoint: { type: "string", default: "tcp://localhost:5555" },
  },
});

const cabinetIds = values.cabinets.split(",").map((id) => id.trim());
const intervalMs = Number(values.interval) * 1000;
// Message IDs must never repeat, including across runs.
const runId = Date.now().toString(36);
let count = 0;
// Messages sent, so every message ID is new.
let sent = 0;
// ADCs whose connection has been dropped with the "drop" command.
const dropped = new Set<string>();

type AlarmPayload = {
  alarm_id: string;
  type: string;
  severity: "INFO" | "WARNING" | "CRITICAL";
  raised_at: number;
};
// Alarms sent from each ADC and not yet cleared, for the "clear" command.
const raised = new Map<string, AlarmPayload[]>();

// T_DOSE_WINDOW in conf/constants.ts: how late a dose may be dispensed.
const DOSE_WINDOW_SECONDS = 30 * 60;

// The HMS database, opened the first time a command needs it.
let dbPromise: Promise<Database> | undefined;
function database(): Promise<Database> {
  dbPromise ??= open({
    filename: process.env.DB_FILE ?? "hms.db",
    driver: sqlite3.Database,
  }).then(async (db) => {
    await db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    return db;
  });
  return dbPromise;
}

type DrawerRow = {
  drawer_id: string;
  medication_id: string;
  quantity: number;
  par_min: number;
};

// The cabinet's drawers as the HMS last heard them.
async function drawersOf(cabinetId: string): Promise<DrawerRow[]> {
  return (await database()).all<DrawerRow[]>(
    `SELECT i.drawer_id, i.medication_id, i.quantity, m.par_min
     FROM inventory i JOIN medications m USING (medication_id)
     WHERE i.cabinet_id = ? ORDER BY i.drawer_id`,
    cabinetId,
  );
}

// Total count of each medication in a cabinet.
function totals(drawers: DrawerRow[]): Map<string, number> {
  const sums = new Map<string, number>();
  for (const d of drawers) {
    sums.set(d.medication_id, (sums.get(d.medication_id) ?? 0) + d.quantity);
  }
  return sums;
}

const sockets = cabinetIds.map((cabinetId) => {
  // The HMS knows each ADC by this ID, so it must be the cabinet ID.
  // Encrypted with CurveZMQ, like a real ADC (INT-NFR-002).
  const { publicKey, secretKey } = curveKeyPair();
  const socket = new Dealer({
    routingId: cabinetId,
    linger: 0,
    curveServerKey: keys.serverPublicKey,
    curvePublicKey: publicKey,
    curveSecretKey: secretKey,
  });
  socket.connect(values.endpoint);
  // Read replies so they don't pile up, and acknowledge configuration
  // updates as a real ADC would (HMS-FR-014).
  (async () => {
    try {
      for await (const [reply] of socket) {
        if (dropped.has(cabinetId)) continue;
        const message = JSON.parse(reply.toString());
        if (message.message_type === "NACK") {
          console.error(`${cabinetId}: ${reply.toString()}`);
        }
        if (message.message_type === "CONFIG_UPDATE") {
          void send(socket, cabinetId, "ACK", { reply_to: message.message_id });
          console.log(
            `${cabinetId} accepted ${message.payload.config_type} version ${message.payload.version}.`,
          );
        }
      }
    } catch {
      // The socket was closed.
    }
  })();
  return { cabinetId, socket };
});

// Sends one message from an ADC.
function send(
  socket: Dealer,
  cabinetId: string,
  type: string,
  payload?: object,
): Promise<void> {
  return socket.send(
    JSON.stringify({
      message_id: `${cabinetId}-${type}-${runId}-${++sent}`,
      protocol_version: 2,
      cabinet_id: cabinetId,
      // The demo database's key for this ADC (INT-NFR-001).
      credential: `demo-key-${cabinetId}`,
      occurred_at: Math.floor(Date.now() / 1000),
      message_type: type,
      payload,
    }),
  );
}

async function beat(): Promise<void> {
  count++;
  await Promise.all(
    sockets
      .filter(({ cabinetId }) => !dropped.has(cabinetId))
      .map(({ cabinetId, socket }) => send(socket, cabinetId, "HEARTBEAT")),
  );
}

console.log(
  `Sending heartbeats every ${values.interval} s for ${cabinetIds.join(", ")}.`,
);
await beat();
const timer = setInterval(() => void beat(), intervalMs);
console.log('Type "help" for demo commands.');

// Sends an alarm from an ADC and remembers it for "clear".
async function sendAlarm(
  socket: Dealer,
  cabinetId: string,
  type: string,
  severity: AlarmPayload["severity"],
): Promise<void> {
  const alarm: AlarmPayload = {
    alarm_id: `${cabinetId}-${type}-${runId}-${sent + 1}`,
    type,
    severity,
    raised_at: Math.floor(Date.now() / 1000),
  };
  await send(socket, cabinetId, "ALARM", alarm);
  raised.set(cabinetId, [...(raised.get(cabinetId) ?? []), alarm]);
  console.log(
    `Sent a ${severity.toLowerCase()} ${type} alarm from ${cabinetId}.`,
  );
}

// Alarms each command sends straight from the ADC.
const ADC_ALARMS: Record<string, [string, AlarmPayload["severity"]]> = {
  fault: ["DRAWER_OPEN_TIMEOUT", "CRITICAL"],
  doorajar: ["DOOR_AJAR", "WARNING"],
  tamper: ["TAMPER", "CRITICAL"],
};

// Commands that send messages from one ADC, so it must not be dropped.
const CABINET_COMMANDS = new Set([
  "dispense",
  ...Object.keys(ADC_ALARMS),
  "badlogins",
  "lowstock",
  "restock",
  "misseddose",
  "clear",
]);

// Commands typed into the terminal.
async function runCommand(line: string): Promise<void> {
  const [command, cabinetId] = line.trim().split(/\s+/);
  const cabinet = sockets.find((entry) => entry.cabinetId === cabinetId);
  if (CABINET_COMMANDS.has(command) && cabinet && dropped.has(cabinetId)) {
    console.log(`Run restore ${cabinetId} before sending cabinet events.`);
  } else if (command === "dispense" && cabinet) {
    await send(cabinet.socket, cabinetId, "EVENT", {
      records: [
        {
          event_type: "DISPENSE_COMPLETED",
          medication_id: "MED-ACET",
          quantity: 1,
        },
      ],
    });
    console.log(`Sent a dispense event from ${cabinetId}.`);
  } else if (command in ADC_ALARMS && cabinet) {
    const [type, severity] = ADC_ALARMS[command];
    await sendAlarm(cabinet.socket, cabinetId, type, severity);
  } else if (command === "badlogins" && cabinet) {
    // Three unknown badges in a row, then the alarm, as a real ADC would.
    const now = Math.floor(Date.now() / 1000);
    await send(cabinet.socket, cabinetId, "EVENT", {
      records: [2, 1, 0].map((ago) => ({
        event_type: "AUTH_FAILED",
        occurred_at: now - ago * 5,
        details: { attempted_badge: "B-9417", reason: "UNKNOWN_BADGE" },
      })),
    });
    await sendAlarm(
      cabinet.socket,
      cabinetId,
      "REPEATED_FAILED_LOGIN",
      "WARNING",
    );
  } else if (command === "lowstock" && cabinet) {
    // Drop the first well-stocked medication to half its PAR_MIN. The
    // HMS raises LOW_STOCK itself from the new count (HMS-FR-010).
    const drawers = await drawersOf(cabinetId);
    const sums = totals(drawers);
    const target = drawers.find((d) => sums.get(d.medication_id)! > d.par_min);
    if (!target) {
      console.log(`Every medication in ${cabinetId} is already low.`);
      return;
    }
    const count = Math.floor(target.par_min / 2);
    const same = drawers.filter(
      (d) => d.medication_id === target.medication_id,
    );
    await send(cabinet.socket, cabinetId, "INVENTORY", {
      drawers: same.map((d, i) => ({
        drawer_id: d.drawer_id,
        medication_id: d.medication_id,
        quantity: i === 0 ? count : 0,
      })),
    });
    console.log(
      `${cabinetId} reported ${count} ${target.medication_id} (PAR_MIN ${target.par_min}). LOW_STOCK appears under Alarms.`,
    );
  } else if (command === "restock" && cabinet) {
    const drawers = await drawersOf(cabinetId);
    const sums = totals(drawers);
    const low = drawers.filter((d) => sums.get(d.medication_id)! <= d.par_min);
    if (low.length === 0) {
      console.log(`Nothing in ${cabinetId} is low.`);
      return;
    }
    // Filled to three times PAR_MIN, like the demo seed.
    await send(cabinet.socket, cabinetId, "INVENTORY", {
      drawers: low.map((d) => ({
        drawer_id: d.drawer_id,
        medication_id: d.medication_id,
        quantity: d.par_min * 3,
      })),
    });
    const meds = [...new Set(low.map((d) => d.medication_id))];
    console.log(
      `Restocked ${meds.join(", ")} in ${cabinetId}. LOW_STOCK clears.`,
    );
  } else if (command === "misseddose" && cabinet) {
    // An order due just over T_DOSE_WINDOW ago with no dispense. The HMS
    // marks it missed and raises MISSED_DOSE within a second (HMS-FR-009).
    const db = await database();
    const [drawer] = await drawersOf(cabinetId);
    const pharmacist = await db.get<{ user_id: string }>(
      `SELECT user_id FROM users WHERE username = 'demo.pharmacist'`,
    );
    if (!drawer || !pharmacist) {
      console.log(
        `${cabinetId} has no stocked medication, or there is no demo.pharmacist.`,
      );
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    const orderId = `ORD-DEMO-${randomUUID().slice(0, 8)}`;
    await db.run(
      `INSERT INTO dose_orders
         (order_id, medication_id, quantity, scheduled_at, ward_id, cabinet_id,
          created_by, created_at, updated_at)
       SELECT ?, ?, 1, ?, ward_id, cabinet_id, ?, ?, ?
       FROM cabinets WHERE cabinet_id = ?`,
      orderId,
      drawer.medication_id,
      now - DOSE_WINDOW_SECONDS - 60,
      pharmacist.user_id,
      now,
      now,
      cabinetId,
    );
    console.log(
      `Added overdue order ${orderId} (${drawer.medication_id}) for ${cabinetId}. MISSED_DOSE appears under Alarms.`,
    );
  } else if (command === "clear" && cabinet) {
    const alarms = raised.get(cabinetId) ?? [];
    const now = Math.floor(Date.now() / 1000);
    for (const alarm of alarms) {
      await send(cabinet.socket, cabinetId, "ALARM", {
        ...alarm,
        cleared_at: now,
      });
    }
    raised.delete(cabinetId);
    console.log(
      `Cleared ${alarms.length} alarm(s) from ${cabinetId}. Acknowledged ones leave the list.`,
    );
  } else if (command === "drop" && cabinet) {
    dropped.add(cabinetId);
    console.log(`Dropped ${cabinetId}. It shows Offline after about 30 s.`);
  } else if (command === "restore" && cabinet) {
    dropped.delete(cabinetId);
    await send(cabinet.socket, cabinetId, "HEARTBEAT");
    console.log(`Restored ${cabinetId}.`);
  } else if (command === "blackout") {
    for (const id of cabinetIds) dropped.add(id);
    console.log(`Dropped all ADCs. The network alarm fires after about 30 s.`);
  } else if (command === "restore" && cabinetId === "all") {
    dropped.clear();
    await beat();
    console.log(`Restored all ADCs.`);
  } else if (command === "list") {
    for (const id of cabinetIds) {
      console.log(`${id}: ${dropped.has(id) ? "dropped" : "sending"}`);
    }
  } else if (command) {
    console.log(
      `Commands: dispense, fault, doorajar, tamper, badlogins, lowstock, restock, misseddose, clear, drop, restore (each followed by an ADC); blackout, restore all, list, help. ADCs: ${cabinetIds.join(", ")}`,
    );
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  void runCommand(line).catch((err) =>
    console.error("Demo command failed:", err),
  );
});

process.on("SIGINT", () => {
  clearInterval(timer);
  for (const { socket } of sockets) socket.close();
  console.log(`\nStopped after ${count} rounds.`);
  process.exit(0);
});
