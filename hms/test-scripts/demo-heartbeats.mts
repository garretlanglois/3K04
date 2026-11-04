/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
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
 *   blackout             drop every ADC to trigger the network alarm
 *   restore all          start every dropped ADC sending again
 *   list                 show which ADCs are sending
 *
 * Usage: npm run demo-heartbeats
 *   --cabinets  comma-separated cabinet IDs (default: the Online demo ADCs)
 *   --interval  seconds between heartbeats (default 10, the T_HB)
 *   --endpoint  proxy ROUTER address (default tcp://localhost:5555)
 */

import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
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

// Commands typed into the terminal.
async function runCommand(line: string): Promise<void> {
  const [command, cabinetId] = line.trim().split(/\s+/);
  const cabinet = sockets.find((entry) => entry.cabinetId === cabinetId);
  if (
    (command === "dispense" || command === "fault") &&
    dropped.has(cabinetId)
  ) {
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
  } else if (command === "drop" && cabinet) {
    dropped.add(cabinetId);
    console.log(`Dropped ${cabinetId}. It shows Offline after about 30 s.`);
  } else if (command === "restore" && cabinet) {
    dropped.delete(cabinetId);
    await send(cabinet.socket, cabinetId, "HEARTBEAT");
    console.log(`Restored ${cabinetId}.`);
  } else if (command === "fault" && cabinet) {
    await send(cabinet.socket, cabinetId, "ALARM", {
      alarm_id: `${cabinetId}-FAULT-${runId}-${sent + 1}`,
      type: "DRAWER_OPEN_TIMEOUT",
      severity: "CRITICAL",
    });
    console.log(`Sent a critical alarm from ${cabinetId}.`);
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
      `Commands: dispense <ADC>, drop <ADC>, restore <ADC>, fault <ADC>, blackout, restore all, list, help. ADCs: ${cabinetIds.join(", ")}`,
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
