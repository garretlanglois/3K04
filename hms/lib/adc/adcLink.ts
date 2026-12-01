/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: The HMS side of the ZeroMQ link to the ADCs. Connects a DEALER
 * socket to the proxy (zmq/proxy.mts), stores each ADC message through
 * adcIngest.ts, and replies with an ACK or NACK addressed to that ADC.
 * Also sends the outbox: messages such as CONFIG_UPDATE that are resent
 * every T_ACK until the ADC acknowledges them (HMS-NFR-012).
 */

import { randomUUID } from "node:crypto";
import { Dealer } from "zeromq";
import { config } from "../../conf/config";
import { T_ACK_SECONDS } from "../../conf/constants";
import {
  acknowledgeOutbound,
  markOutboundRejected,
  markOutboundSent,
  selectDueOutbound,
} from "../db";
import { ingestAdcMessage } from "./adcIngest";
import {
  ACKNOWLEDGED_MESSAGE_TYPES,
  PROTOCOL_VERSION,
  nowSeconds,
} from "./adcProtocol";
import { setProxyStatus } from "../dashboard/systemStatus";
import { answerConfigRequest } from "./configSync";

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
  // Read with the async iterator rather than events.on(), which shares one
  // lazily created emitter per process and fails in some test setups.
  setProxyStatus("DISCONNECTED");
  void (async () => {
    for await (const event of socket.events) {
      if (event.type === "connect") setProxyStatus("CONNECTED");
      if (event.type === "disconnect") setProxyStatus("DISCONNECTED");
    }
  })().catch(() => {});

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
  const raw = frames[1].toString();
  const result = await ingestAdcMessage(cabinetId, raw);
  // Replies about a SYNC_BATCH name the batch (HMS-FR-015).
  const batchId = readBatchId(raw);

  switch (result.kind) {
    case "stored":
    case "duplicate": {
      const { message } = result;
      if (ACKNOWLEDGED_MESSAGE_TYPES.includes(message.message_type)) {
        await sendMessage(cabinetId, "ACK", {
          reply_to: message.message_id,
          ...batchId,
        });
      }
      // Back from Offline: ask for its current status and send what it
      // missed, such as a new configuration (HMS-FR-007, HMS-FR-014).
      if (result.reconnected) {
        await sendMessage(cabinetId, "STATUS_REQUEST", {});
        await sendQueued(nowSeconds(), cabinetId);
      }
      return;
    }
    case "rejected":
      console.warn(
        `[adc-link] rejected message from ${cabinetId}: ${result.code} ${result.error}`,
      );
      await sendMessage(cabinetId, "NACK", {
        ...batchId,
        reply_to: result.messageId,
        error_code: result.code,
        error: result.error,
      });
      return;
    case "ignored": {
      const command = result.message;
      if (command.message_type === "ACK") {
        await acknowledgeOutbound(
          cabinetId,
          command.payload.reply_to,
          nowSeconds(),
        );
      } else if (command.message_type === "NACK") {
        await markOutboundRejected(
          cabinetId,
          command.payload.reply_to,
          command.payload.error_code,
        );
      } else {
        const answer = await answerConfigRequest(cabinetId, command);
        if (answer) await sendMessage(cabinetId, answer.type, answer.payload);
        else await sendQueued(nowSeconds(), cabinetId);
      }
      return;
    }
  }
}

// Sends each outbox message that hasn't been acknowledged, if it was never
// sent or was last sent at least T_ACK ago; or all of one cabinet's.
export async function sendQueued(
  now: number = nowSeconds(),
  cabinetId?: string,
): Promise<void> {
  for (const m of await selectDueOutbound(now - T_ACK_SECONDS, cabinetId)) {
    const payload = JSON.parse(m.payload_json);
    // Record the attempt first so even an immediate ACK can confirm it.
    await markOutboundSent(m.message_id, now);
    await sendMessage(
      m.cabinet_id,
      m.message_type,
      payload,
      m.message_id,
    ).catch(() => {});
  }
}

function readBatchId(raw: string): { batch_id?: string } {
  try {
    const batchId = JSON.parse(raw)?.payload?.batch_id;
    return typeof batchId === "string" ? { batch_id: batchId } : {};
  } catch {
    return {};
  }
}

// Sends a message with the common header (INT-FR-001), addressed to one
// cabinet (INT-FR-004). If that ADC isn't connected, the proxy drops it.
export function sendMessage(
  cabinetId: string,
  messageType: string,
  payload: object,
  messageId: string = randomUUID(),
): Promise<void> {
  return sendToAdc(cabinetId, {
    message_id: messageId,
    credential: config.hmsCredential,
    message_type: messageType,
    protocol_version: PROTOCOL_VERSION,
    cabinet_id: cabinetId,
    occurred_at: nowSeconds(),
    payload,
  });
}
