/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: The HMS side of the ZeroMQ link to the ADCs. Connects a DEALER
 * socket to the proxy (zmq/proxy.mts), receives ADC messages, and sends
 * messages to a specific ADC. Received messages are only logged for now.
 */

import { Dealer } from "zeromq";
import { config } from "../conf/config";

type AdcLink = {
  socket: Dealer;
  // Previous send; each new send waits for it (see send()).
  lastSend: Promise<void>;
};

// Same reason as the database connection: Next.js may load this module more
// than once, so the socket lives on globalThis to keep it to one.
const globalForAdc = globalThis as typeof globalThis & {
  hmsAdcLink?: AdcLink;
};

// Opens the connection to the proxy and starts handling ADC messages.
// Safe to call more than once. If the proxy isn't running yet, ZeroMQ keeps
// retrying in the background.
export function startAdcLink(): void {
  if (globalForAdc.hmsAdcLink) return;

  const socket = new Dealer();
  // Fail a send instead of waiting forever when the proxy is down.
  socket.sendTimeout = 5000;
  socket.connect(config.zmqProxyEndpoint);

  globalForAdc.hmsAdcLink = { socket, lastSend: Promise.resolve() };
  console.log(`[adc-link] connecting to proxy at ${config.zmqProxyEndpoint}`);

  void receiveLoop(socket);
}

// Sends a JSON message to one ADC, addressed by its cabinet ID.
// If that ADC isn't connected, the proxy drops the message.
export function sendToAdc(cabinetId: string, message: object): Promise<void> {
  return send([cabinetId, JSON.stringify(message)]);
}

// A zeromq socket rejects a send while another is still in progress, so
// sends are chained to run one at a time.
function send(frames: string[]): Promise<void> {
  const link = globalForAdc.hmsAdcLink;
  if (!link) {
    return Promise.reject(new Error("ADC link has not been started."));
  }

  const result = link.lastSend.then(() => link.socket.send(frames));
  link.lastSend = result.catch(() => {});
  return result;
}

async function receiveLoop(socket: Dealer): Promise<void> {
  try {
    for await (const frames of socket) {
      await handleFrames(frames).catch((err) => {
        console.error("[adc-link] failed to handle message:", err);
      });
    }
  } catch (err) {
    console.error("[adc-link] receive loop stopped:", err);
  }
}

// The proxy delivers ADC messages as [cabinetId, body].
async function handleFrames(frames: Buffer[]): Promise<void> {
  if (frames.length !== 2) {
    console.warn(
      `[adc-link] ignored message with ${frames.length} frames (expected 2)`,
    );
    return;
  }

  const cabinetId = frames[0].toString();

  let message: unknown;
  try {
    message = JSON.parse(frames[1].toString());
  } catch {
    console.warn(`[adc-link] ${cabinetId} sent a message that isn't JSON`);
    await sendToAdc(cabinetId, {
      type: "ERROR",
      error: "Message must be valid JSON.",
    });
    return;
  }

  // Placeholder: log the message. Validation and storage come later.
  console.log(
    `[ADC message] from ${cabinetId}`,
    JSON.stringify(message, null, 2),
  );

  const messageId =
    typeof message === "object" && message !== null && "message_id" in message
      ? message.message_id
      : null;
  await sendToAdc(cabinetId, { type: "ACK", message_id: messageId });
}
