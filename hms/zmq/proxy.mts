/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: ZeroMQ proxy between the ADCs and the HMS. ADC DEALER sockets
 * connect to the ROUTER side; the HMS DEALER socket connects to the DEALER
 * side. Runs as its own process: npm run proxy
 *
 * Message flow:
 *   ADC -> HMS: the ADC sends [body]. The ROUTER adds the ADC's routing ID,
 *               so the HMS receives [cabinetId, body].
 *   HMS -> ADC: the HMS sends [cabinetId, body]. The ROUTER uses the first
 *               frame to pick the ADC, which receives [body].
 * Each ADC must set its routing ID to its cabinet ID before connecting.
 */

import { Dealer, Proxy, Router } from "zeromq";

const ADC_ENDPOINT = process.env.ZMQ_ADC_BIND ?? "tcp://*:5555";
const HMS_ENDPOINT = process.env.ZMQ_HMS_BIND ?? "tcp://*:5556";

const router = new Router();
// Let a reconnecting ADC take over its routing ID from the old connection.
router.handover = true;

const proxy = new Proxy(router, new Dealer());

await proxy.frontEnd.bind(ADC_ENDPOINT);
await proxy.backEnd.bind(HMS_ENDPOINT);
console.log(`[proxy] ADCs connect to ${ADC_ENDPOINT}`);
console.log(`[proxy] HMS connects to ${HMS_ENDPOINT}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => proxy.terminate());
}

await proxy.run();
console.log("[proxy] stopped");
