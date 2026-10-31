/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Acts as one ADC for testing. Connects a DEALER socket to the
 * proxy, sends one message, and prints the HMS reply.
 *
 * Usage: node test-scripts/fake-adc.mts --cabinet ADC-1 --body '{"...": 1}'
 *   --endpoint  proxy ROUTER address (default tcp://localhost:5555)
 *   --timeout   ms to wait for a reply (default 3000)
 * Exits 0 with the reply on stdout, or 2 if no reply arrives in time.
 */

import { parseArgs } from "node:util";
import { Dealer } from "zeromq";

const { values } = parseArgs({
  options: {
    cabinet: { type: "string", default: "ADC-1" },
    body: { type: "string", default: "{}" },
    endpoint: { type: "string", default: "tcp://localhost:5555" },
    timeout: { type: "string", default: "3000" },
  },
});

const socket = new Dealer({
  // The HMS addresses replies by this ID, so it must be the cabinet ID.
  routingId: values.cabinet,
  receiveTimeout: Number(values.timeout),
  sendTimeout: Number(values.timeout),
  linger: 0,
});
socket.connect(values.endpoint);

let exitCode = 0;
try {
  await socket.send(values.body);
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
