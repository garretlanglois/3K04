/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: The HMS side of the ZeroMQ link to the ADCs. Connects a DEALER
 * socket to the proxy (zmq/proxy.mts), stores each ADC message through
 * adcIngest.ts, and replies with an ACK or NACK addressed to that ADC.
 */

import { randomUUID } from "node:crypto";
import { Dealer } from "zeromq";
import { config } from "../../conf/config";
import { ingestAdcMessage } from "./adcIngest";
import {
  ACKNOWLEDGED_MESSAGE_TYPES,
  PROTOCOL_VERSION,
  nowSeconds,
} from "./adcProtocol";
import { setProxyStatus } from "../dashboard/systemStatus";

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

  // Track the proxy connection for the dashboard. ZeroMQ reconnects on its
  // own, so these fire again whenever the proxy goes down or comes back.
  setProxyStatus("DISCONNECTED");
  socket.events.on("connect", () => setProxyStatus("CONNECTED"));
  socket.events.on("disconnect", () => setProxyStatus("DISCONNECTED"));

  socket.connect(config.zmqProxyEndpoint);

  globalForAdc.hmsAdcLink = { socket, lastSend: Promise.resolve() };
  console.log(`[adc-link] connecting to proxy at ${config.zmqProxyEndpoint}`);

  void receiveLoop(socket);
}

// Closes the connection to the proxy. Used by tests and shutdown.
export async function stopAdcLink(): Promise<void> {
  const link = globalForAdc.hmsAdcLink;
  if (!link) return;
  globalForAdc.hmsAdcLink = undefined;
  await link.lastSend;
  link.socket.close();
  setProxyStatus("DISCONNECTED");
}

function sendToAdc(cabinetId: string, message: object): Promise<void> {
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
    // Closing the socket (stopAdcLink) also ends the loop; that's expected.
    if (!socket.closed) {
      console.error("[adc-link] receive loop stopped:", err);
    }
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
  const result = await ingestAdcMessage(cabinetId, frames[1].toString());

  switch (result.kind) {
    case "stored":
    case "duplicate": {
      const { message } = result;
      if (ACKNOWLEDGED_MESSAGE_TYPES.includes(message.message_type)) {
        await sendMessage(cabinetId, "ACK", { reply_to: message.message_id });
      }
      // Back from Offline: ask for its current status (HMS-FR-007).
      if (result.reconnected) {
        await sendMessage(cabinetId, "STATUS_REQUEST", {});
      }
      return;
    }
    case "rejected":
      console.warn(
        `[adc-link] rejected message from ${cabinetId}: ${result.code} ${result.error}`,
      );
      await sendMessage(cabinetId, "NACK", {
        reply_to: result.messageId,
        error_code: result.code,
        error: result.error,
      });
      return;
    case "ignored":
      return;
  }
}

// Sends a message with the common header (INT-FR-001), addressed to one
// cabinet (INT-FR-004). If that ADC isn't connected, the proxy drops it.
export function sendMessage(
  cabinetId: string,
  messageType: string,
  payload: object,
): Promise<void> {
  return sendToAdc(cabinetId, {
    message_id: randomUUID(),
    message_type: messageType,
    protocol_version: PROTOCOL_VERSION,
    cabinet_id: cabinetId,
    occurred_at: nowSeconds(),
    payload,
  });
}
