/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Shared setup for tests that talk to the HMS the way ADCs do: a
 * temporary database, a ZeroMQ proxy on free local ports (the same setup
 * as zmq/proxy.mts), the HMS's ADC link and fake ADC sockets. Call
 * startHarness() before importing any HMS module, because the HMS reads
 * its database file and proxy address when first imported.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Database } from "sqlite";
import { curveKeyPair, Dealer, Proxy, Router } from "zeromq";
import keys from "../../zmq/curve-keys.json";

export type Harness = Awaited<ReturnType<typeof startHarness>>;

// A message from the HMS to an ADC.
export type HmsMessage = {
  message_id: string;
  message_type: string;
  protocol_version: number;
  cabinet_id: string;
  occurred_at: number;
  payload: Record<string, unknown>;
};

export async function startHarness(name: string) {
  const tempDir = mkdtempSync(path.join(tmpdir(), `hms-${name}-`));
  // Encrypted towards the ADCs, as in zmq/proxy.mts (INT-NFR-002).
  const router = new Router({
    curveServer: true,
    curveSecretKey: keys.serverSecretKey,
  });
  router.handover = true;
  const proxy = new Proxy(router, new Dealer());
  await proxy.frontEnd.bind("tcp://127.0.0.1:*");
  await proxy.backEnd.bind("tcp://127.0.0.1:*");
  const proxyRun = proxy.run();

  process.env.DB_FILE = path.join(tempDir, "hms-test.db");
  process.env.ZMQ_PROXY_ENDPOINT = proxy.backEnd.lastEndpoint!;
  const dbModule = await import("../../lib/db");
  const db = await dbModule.getDb();
  // If an HMS module was imported before this ran, the HMS would be using
  // the real database and proxy. Refuse rather than touch them.
  const [{ file }] = await db.all<{ file: string }[]>("PRAGMA database_list");
  if (!file.startsWith(realpathSync(tempDir))) {
    await dbModule.closeDb();
    throw new Error(
      `The HMS opened ${file}, not the test database. Import HMS modules (even conf/config) only after startHarness().`,
    );
  }
  const link = await import("../../lib/adc/adcLink");
  link.startAdcLink();

  const sockets: Dealer[] = [];
  let counter = 0;
  const now = () => Math.floor(Date.now() / 1000);

  const harness = {
    db: db as Database,
    now,
    // Where ADCs connect (the proxy's encrypted side).
    endpoint: proxy.frontEnd.lastEndpoint!,

    // Adds active cabinets on a ward (created if new) to the registry.
    async register(wardId: string, ...cabinetIds: string[]) {
      await harness.db.run(
        "INSERT OR IGNORE INTO wards (ward_id, name) VALUES (?, ?)",
        wardId,
        wardId,
      );
      for (const id of cabinetIds) {
        await harness.db.run(
          `INSERT INTO cabinets (cabinet_id, ward_id, registered_at, credential_ref)
           VALUES (?, ?, ?, 'test-key')`,
          id,
          wardId,
          now() - 3600,
        );
      }
    },

    // A fake ADC. Its ZeroMQ routing ID is its cabinet ID. encrypted:
    // false connects without CurveZMQ, which the proxy refuses.
    async adc(cabinetId: string, encrypted = true): Promise<Dealer> {
      const { publicKey, secretKey } = curveKeyPair();
      const socket = new Dealer({
        ...(encrypted && {
          curveServerKey: keys.serverPublicKey,
          curvePublicKey: publicKey,
          curveSecretKey: secretKey,
        }),
        routingId: cabinetId,
        receiveTimeout: 5000,
        sendTimeout: 5000,
        linger: 0,
      });
      socket.connect(proxy.frontEnd.lastEndpoint!);
      sockets.push(socket);
      // Give the proxy time to learn the routing ID.
      await new Promise((resolve) => setTimeout(resolve, 100));
      return socket;
    },

    // A message with the common header (INT-FR-001), signed with the
    // cabinets' test key, as JSON text. header overrides header fields,
    // such as occurred_at or credential.
    message(type: string, payload?: object, header: object = {}): string {
      return JSON.stringify({
        message_id: `${type}-${++counter}`,
        message_type: type,
        protocol_version: 1,
        occurred_at: now(),
        credential: "test-key",
        payload,
        ...header,
      });
    },

    async receive(adc: Dealer): Promise<HmsMessage> {
      const [frame] = await adc.receive();
      return JSON.parse(frame.toString());
    },

    // Waits until check() returns something truthy, and returns it.
    async waitFor<T>(check: () => Promise<T> | T, ms = 5000): Promise<T> {
      const deadline = Date.now() + ms;
      for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Not true within ${ms} ms`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },

    // Stops the HMS side (ADC link and database) and starts it again, as a
    // server restart would.
    async restartHms() {
      await link.stopAdcLink();
      await dbModule.closeHistoryDb();
      await dbModule.closeDb();
      harness.db = await dbModule.getDb();
      link.startAdcLink();
    },

    async stop() {
      for (const socket of sockets) socket.close();
      await link.stopAdcLink();
      proxy.terminate();
      await proxyRun;
      await dbModule.closeHistoryDb();
      await dbModule.closeDb();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
  return harness;
}
