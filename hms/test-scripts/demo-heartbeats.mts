/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Keeps the demo ADCs Online. The dashboard shows an ADC as
 * Offline once it misses N_MISS heartbeats, so this acts as each Online
 * cabinet from scripts/seed-demo-db.ts and sends a HEARTBEAT every T_HB
 * through the proxy. Stop it (Ctrl+C) to watch them go Offline.
 *
 * Usage: npm run demo-heartbeats
 *   --cabinets  comma-separated cabinet IDs (default: the Online demo ADCs)
 *   --interval  seconds between heartbeats (default 10, the T_HB)
 *   --endpoint  proxy ROUTER address (default tcp://localhost:5555)
 */

import { parseArgs } from "node:util";
import { Dealer } from "zeromq";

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

const sockets = cabinetIds.map((cabinetId) => {
  // The HMS knows each ADC by this ID, so it must be the cabinet ID.
  const socket = new Dealer({ routingId: cabinetId, linger: 0 });
  socket.connect(values.endpoint);
  // Read and drop any replies so they don't pile up.
  (async () => {
    try {
      for await (const [reply] of socket) {
        const text = reply.toString();
        if (text.includes('"NACK"')) console.error(`${cabinetId}: ${text}`);
      }
    } catch {
      // The socket was closed.
    }
  })();
  return { cabinetId, socket };
});

async function beat(): Promise<void> {
  count++;
  await Promise.all(
    sockets.map(({ cabinetId, socket }) =>
      socket.send(
        JSON.stringify({
          message_id: `${cabinetId}-HB-${runId}-${count}`,
          protocol_version: 1,
          occurred_at: Math.floor(Date.now() / 1000),
          message_type: "HEARTBEAT",
        }),
      ),
    ),
  );
}

console.log(
  `Sending heartbeats every ${values.interval} s for ${cabinetIds.join(", ")}.`,
);
await beat();
const timer = setInterval(() => void beat(), intervalMs);

process.on("SIGINT", () => {
  clearInterval(timer);
  for (const { socket } of sockets) socket.close();
  console.log(`\nStopped after ${count} rounds.`);
  process.exit(0);
});
