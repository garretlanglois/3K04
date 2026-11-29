/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Acts as one ADC for testing. Connects a DEALER socket to the
 * proxy, sends one message, and prints the HMS reply.
 *
 * Usage: node test-scripts/fake-adc.mts --cabinet ADC-1 --body '{"...": 1}'
 *   --credential  the cabinet's key, added to the body if it has none
 *                 (default: the demo database's key for the cabinet)
 *   --endpoint  proxy ROUTER address (default tcp://localhost:5555)
 *   --timeout   ms to wait for a reply (default 3000)
 * Exits 0 with the reply on stdout, or 2 if no reply arrives in time.
 */

import { parseArgs } from "node:util";
import { curveKeyPair, Dealer } from "zeromq";
import keys from "../zmq/curve-keys.json" with { type: "json" };

const { values } = parseArgs({
  options: {
    cabinet: { type: "string", default: "ADC-1" },
    body: { type: "string", default: "{}" },
    endpoint: { type: "string", default: "tcp://localhost:5555" },
    timeout: { type: "string", default: "3000" },
    credential: { type: "string" },
  },
});

// Encrypted with CurveZMQ, like a real ADC (INT-NFR-002).
const { publicKey, secretKey } = curveKeyPair();

const socket = new Dealer({
  // The HMS addresses replies by this ID, so it must be the cabinet ID.
  routingId: values.cabinet,
  curveServerKey: keys.serverPublicKey,
  curvePublicKey: publicKey,
  curveSecretKey: secretKey,
  receiveTimeout: Number(values.timeout),
  sendTimeout: Number(values.timeout),
  linger: 0,
});
socket.connect(values.endpoint);

let exitCode = 0;
try {
  // Sign the message with the cabinet's key (INT-NFR-001) unless the body
  // already has one, or isn't a JSON object (to test malformed messages).
  let body = values.body;
  try {
    const message = JSON.parse(body);
    if (message && typeof message === "object" && !("credential" in message)) {
      message.credential = values.credential ?? `demo-key-${values.cabinet}`;
      body = JSON.stringify(message);
    }
  } catch {
    // Sent as is.
  }
  await socket.send(body);
  const [reply] = await socket.receive();
  console.log(reply.toString());
} catch (err) {
  const code = (err as { code?: string }).code;
  if (code === "EAGAIN") {
    console.error(`No reply within ${values.timeout}ms.`);
    exitCode = 2;
  } else {
    throw err;
  }
} finally {
  socket.close();
}
process.exit(exitCode);
