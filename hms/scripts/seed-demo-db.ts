/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Builds a database file for demonstrating the HMS, filled with
 * pre-made ADCs and their history: wards, medications, staff accounts,
 * ten cabinets in different states, 35 days of dispensing events, alarms,
 * inventory, dose orders and configuration versions.
 *
 * All times are relative to when the script runs, so build the file
 * shortly before the demo. The same data comes out every time; only the
 * dates move.
 *
 * Usage (from the hms folder):
 *   npm run seed-demo                     builds demo.db
 *   npm run seed-demo -- --force          replaces an existing demo.db
 *   npm run seed-demo -- --file other.db  builds another file
 * Then run the app on it:
 *   DB_FILE=demo.db npm run dev:all
 *   npm run demo-heartbeats               keeps the Online ADCs Online
 *
 * The demo accounts from lib/accounts/demoAccounts.ts are created with their usual
 * passwords. The other staff accounts get random passwords that aren't
 * shown, since they exist only as the people in the history.
 */

import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { Database } from "sqlite";

const { values } = parseArgs({
  options: {
    file: { type: "string", default: "demo.db" },
    force: { type: "boolean", default: false },
  },
});

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// How far back the event history goes. Longer than the 30-day search
// limit, so the demo can show that limit too.
const HISTORY_DAYS = 35;

// Drawers below par that aren't restocked in this many days, so they end
// the history with an active LOW_STOCK alarm.
const NEGLECT_DAYS = 4;

// Units left in those drawers at the end.
const LOW_STOCK_FLOOR = 3;

const WARDS = [
  { id: "ICU", name: "ICU" },
  { id: "EMERGENCY", name: "Emergency" },
  { id: "WARD-4B", name: "Ward 4B" },
  { id: "SURGICAL", name: "Surgical" },
  { id: "ONCOLOGY", name: "Oncology" },
];

type Medication = {
  id: string;
  name: string;
  parMin: number;
  maxDispense: number;
  // Controlled substances: wasting a dose needs a witness.
  controlled: boolean;
};

const MEDICATIONS: Medication[] = [
  med("MED-ACET", "Acetaminophen 500 mg tablet", 20, 2, false),
  med("MED-IBU", "Ibuprofen 400 mg tablet", 20, 2, false),
  med("MED-OND", "Ondansetron 4 mg tablet", 12, 2, false),
  med("MED-MET", "Metoprolol 25 mg tablet", 15, 2, false),
  med("MED-CEF", "Cefazolin 1 g vial", 10, 2, false),
  med("MED-HEP", "Heparin 5,000 units/mL injection", 10, 1, false),
  med("MED-INS", "Insulin aspart 100 units/mL pen", 8, 1, false),
  med("MED-MORPH", "Morphine 10 mg/mL injection", 10, 1, true),
  med("MED-HYDRO", "Hydromorphone 2 mg/mL injection", 10, 1, true),
  med("MED-FENT", "Fentanyl 50 mcg/mL injection", 10, 1, true),
  med("MED-OXY", "Oxycodone 5 mg tablet", 15, 2, true),
  med("MED-LORA", "Lorazepam 1 mg tablet", 10, 2, true),
];

// Staff who appear in the history, besides the demo accounts.
const STAFF = [
  { username: "nurse.patel", role: "NURSE", badgeId: "B-1001" },
  { username: "nurse.chen", role: "NURSE", badgeId: "B-1002" },
  { username: "nurse.okafor", role: "NURSE", badgeId: "B-1003" },
  { username: "nurse.tremblay", role: "NURSE", badgeId: "B-1004" },
  { username: "chargenurse.dubois", role: "CHARGE_NURSE", badgeId: "B-1101" },
  { username: "pharmtech.kim", role: "PHARMACY_TECHNICIAN", badgeId: "B-1201" },
  { username: "pharmacist.ali", role: "PHARMACIST", badgeId: "B-1301" },
];

type DemoCabinet = {
  id: string;
  wardId: string;
  registeredDaysAgo: number;
  retiredDaysAgo?: number;
  connection: "ONLINE" | "OFFLINE" | "DATA_ERROR";
  mode: "NORMAL" | "MAINTENANCE" | "FAULT";
  // Seconds since the last valid message. 0 for Online cabinets.
  lastHeardAgo: number;
  meds: string[];
  // Drawers left to run low (see NEGLECT_DAYS).
  lowStock?: string[];
  // Acknowledged an older MEDICATIONS configuration than the latest.
  staleConfig?: boolean;
  // Periods the cabinet was offline; events from them arrive late in a
  // SYNC_BATCH. Days ago, start and end.
  outages?: [number, number][];
};

// The pre-made ADCs. Online ones need heartbeats to stay Online on the
// dashboard (test-scripts/demo-heartbeats.mts sends them).
const CABINETS: DemoCabinet[] = [
  {
    id: "ADC-ICU-01",
    wardId: "ICU",
    registeredDaysAgo: 60,
    connection: "ONLINE",
    mode: "NORMAL",
    lastHeardAgo: 0,
    meds: icuMeds(),
  },
  {
    id: "ADC-ICU-02",
    wardId: "ICU",
    registeredDaysAgo: 60,
    connection: "ONLINE",
    mode: "NORMAL",
    lastHeardAgo: 0,
    meds: icuMeds(),
    lowStock: ["MED-FENT"],
  },
  {
    id: "ADC-ED-01",
    wardId: "EMERGENCY",
    registeredDaysAgo: 60,
    connection: "ONLINE",
    mode: "NORMAL",
    lastHeardAgo: 0,
    meds: [
      "MED-MORPH",
      "MED-HYDRO",
      "MED-FENT",
      "MED-LORA",
      "MED-OND",
      "MED-ACET",
      "MED-IBU",
      "MED-CEF",
      "MED-OXY",
    ],
  },
  {
    id: "ADC-ED-02",
    wardId: "EMERGENCY",
    registeredDaysAgo: 60,
    connection: "ONLINE",
    mode: "MAINTENANCE",
    lastHeardAgo: 0,
    meds: ["MED-MORPH", "MED-LORA", "MED-OND", "MED-ACET", "MED-IBU"],
  },
  {
    id: "ADC-4B-01",
    wardId: "WARD-4B",
    registeredDaysAgo: 60,
    connection: "ONLINE",
    mode: "NORMAL",
    lastHeardAgo: 0,
    meds: ward4bMeds(),
    lowStock: ["MED-INS"],
  },
  {
    id: "ADC-4B-02",
    wardId: "WARD-4B",
    registeredDaysAgo: 60,
    connection: "OFFLINE",
    mode: "NORMAL",
    lastHeardAgo: 2 * HOUR,
    meds: ward4bMeds(),
    outages: [[12, 11.85]],
  },
  {
    id: "ADC-SURG-01",
    wardId: "SURGICAL",
    registeredDaysAgo: 60,
    connection: "ONLINE",
    mode: "FAULT",
    lastHeardAgo: 0,
    meds: surgicalMeds(),
  },
  {
    id: "ADC-SURG-02",
    wardId: "SURGICAL",
    registeredDaysAgo: 45,
    connection: "DATA_ERROR",
    mode: "NORMAL",
    lastHeardAgo: 4 * MINUTE,
    meds: surgicalMeds(),
    staleConfig: true,
  },
  // Retired and replaced by ADC-ONC-02; its history stays.
  {
    id: "ADC-ONC-01",
    wardId: "ONCOLOGY",
    registeredDaysAgo: 60,
    retiredDaysAgo: 10,
    connection: "OFFLINE",
    mode: "NORMAL",
    lastHeardAgo: 10 * DAY,
    meds: oncologyMeds(),
  },
  {
    id: "ADC-ONC-02",
    wardId: "ONCOLOGY",
    registeredDaysAgo: 10,
    connection: "ONLINE",
    mode: "NORMAL",
    lastHeardAgo: 0,
    meds: oncologyMeds(),
  },
];

function med(
  id: string,
  name: string,
  parMin: number,
  maxDispense: number,
  controlled: boolean,
): Medication {
  return { id, name, parMin, maxDispense, controlled };
}

function icuMeds(): string[] {
  return [
    "MED-MORPH",
    "MED-HYDRO",
    "MED-FENT",
    "MED-HEP",
    "MED-INS",
    "MED-LORA",
    "MED-CEF",
    "MED-ACET",
    "MED-OND",
  ];
}

function ward4bMeds(): string[] {
  return [
    "MED-ACET",
    "MED-IBU",
    "MED-OXY",
    "MED-MET",
    "MED-HEP",
    "MED-INS",
    "MED-OND",
    "MED-LORA",
  ];
}

function surgicalMeds(): string[] {
  return [
    "MED-MORPH",
    "MED-HYDRO",
    "MED-OXY",
    "MED-ACET",
    "MED-IBU",
    "MED-CEF",
    "MED-OND",
    "MED-HEP",
  ];
}

function oncologyMeds(): string[] {
  return [
    "MED-OND",
    "MED-MORPH",
    "MED-HYDRO",
    "MED-LORA",
    "MED-ACET",
    "MED-HEP",
    "MED-OXY",
  ];
}

// A seeded random generator (mulberry32), so every run builds the same data.
let seed = 3042026;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function between(min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1));
}

function pick<T>(items: readonly T[]): T {
  return items[Math.floor(random() * items.length)];
}

function pad(n: number): string {
  return String(n).padStart(6, "0");
}

async function main(): Promise<number> {
  const dbFile = path.resolve(values.file);

  // Never replace the app's everyday database by accident.
  if (path.basename(dbFile) === "hms.db") {
    console.error("Use another file name; hms.db is the app's own database.");
    return 1;
  }
  if (existsSync(dbFile)) {
    if (!values.force) {
      console.error(
        `${values.file} already exists. Add --force to replace it.`,
      );
      return 1;
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(dbFile + suffix, { force: true });
    }
  }

  // The app reads DB_FILE when its config loads, so set it first.
  process.env.DB_FILE = dbFile;
  const { closeDb, logAction, withTransaction } = await import("../lib/db");
  const { createUser } = await import("../lib/accounts/auth");
  const { DEMO_ACCOUNTS } = await import("../lib/accounts/demoAccounts");
  const { nowSeconds } = await import("../lib/adc/adcProtocol");

  const now = nowSeconds();
  const setupAt = now - 61 * DAY;

  try {
    // Accounts first: createUser runs its own transaction.
    const users = new Map<string, string>();
    for (const account of DEMO_ACCOUNTS) {
      users.set(account.username, await createUser(account, setupAt));
    }
    for (const person of STAFF) {
      const password = randomBytes(24).toString("base64url");
      users.set(
        person.username,
        await createUser({ ...person, password }, setupAt),
      );
    }
    const userId = (username: string) => users.get(username)!;

    const counts = await withTransaction((db) =>
      seedDemoData(db, { now, userId, logAction }),
    );

    console.log(`Built ${values.file}:`);
    for (const [label, n] of Object.entries(counts)) {
      console.log(`  ${label.padEnd(18)} ${n}`);
    }
    console.log(
      `\nRun the app on it with: DB_FILE=${values.file} npm run dev:all`,
    );
    return 0;
  } finally {
    await closeDb();
  }
}

type SeedContext = {
  now: number;
  userId: (username: string) => string;
  logAction: typeof import("../lib/db").logAction;
};

// Everything except the accounts, in one transaction.
async function seedDemoData(
  db: Database,
  { now, userId, logAction }: SeedContext,
): Promise<Record<string, number>> {
  const itAdmin = userId("demo.itadmin");
  const pharmacist = userId("pharmacist.ali");
  const dispensers = [
    "demo.nurse",
    "demo.chargenurse",
    "nurse.patel",
    "nurse.chen",
    "nurse.okafor",
    "nurse.tremblay",
    "chargenurse.dubois",
  ].map(userId);
  const witnesses = ["demo.chargenurse", "chargenurse.dubois"].map(userId);
  const restockers = ["demo.pharmtech", "pharmtech.kim"].map(userId);
  const medById = new Map(MEDICATIONS.map((m) => [m.id, m]));

  let eventCount = 0;
  let messageCount = 0;
  let alarmCount = 0;
  let orderCount = 0;
  let nextOrder = 10001;
  let nextAlarm = 1;

  // --- Wards, medications and the registry ---

  for (const ward of WARDS) {
    await db.run(
      "INSERT INTO wards (ward_id, name) VALUES (?, ?)",
      ward.id,
      ward.name,
    );
    await logAction(db, {
      userId: itAdmin,
      action: "WARD_CREATED",
      targetType: "WARD",
      targetId: ward.id,
      outcome: "SUCCESS",
      details: { name: ward.name },
      now: now - 60 * DAY - HOUR,
    });
  }

  for (const m of MEDICATIONS) {
    await db.run(
      `INSERT INTO medications (medication_id, name, par_min, max_dispense)
       VALUES (?, ?, ?, ?)`,
      m.id,
      m.name,
      m.parMin,
      m.maxDispense,
    );
  }

  for (const cabinet of CABINETS) {
    const registeredAt = now - cabinet.registeredDaysAgo * DAY;
    const retiredAt = cabinet.retiredDaysAgo
      ? now - cabinet.retiredDaysAgo * DAY
      : null;
    await db.run(
      `INSERT INTO cabinets
         (cabinet_id, ward_id, is_active, registered_at, retired_at,
          credential_ref)
       VALUES (?, ?, ?, ?, ?, ?)`,
      cabinet.id,
      cabinet.wardId,
      retiredAt ? 0 : 1,
      registeredAt,
      retiredAt,
      // The key its messages must carry (INT-NFR-001). Predictable, for
      // the demo scripts.
      `demo-key-${cabinet.id}`,
    );
    await logAction(db, {
      userId: itAdmin,
      cabinetId: cabinet.id,
      action: "ADC_REGISTERED",
      targetType: "CABINET",
      targetId: cabinet.id,
      outcome: "SUCCESS",
      details: { ward_id: cabinet.wardId },
      now: registeredAt,
    });
    if (retiredAt) {
      await logAction(db, {
        userId: itAdmin,
        cabinetId: cabinet.id,
        action: "ADC_RETIRED",
        targetType: "CABINET",
        targetId: cabinet.id,
        outcome: "SUCCESS",
        now: retiredAt,
      });
    }
  }

  // --- Helpers that write the way the ingest code does ---

  async function receive(
    cabinetId: string,
    messageId: string,
    type: string,
    occurredAt: number,
    receivedAt: number,
    payload: object,
  ): Promise<void> {
    await db.run(
      `INSERT INTO received_messages
         (message_id, cabinet_id, message_type, protocol_version,
          occurred_at, received_at, payload_json)
       VALUES (?, ?, ?, 1, ?, ?, ?)`,
      messageId,
      cabinetId,
      type,
      occurredAt,
      receivedAt,
      JSON.stringify(payload),
    );
    messageCount++;
  }

  type EventInput = {
    event_type: string;
    occurred_at: number;
    user_id?: string;
    medication_id?: string;
    order_id?: string;
    quantity?: number;
    details?: object;
  };

  async function storeEvent(
    cabinet: DemoCabinet,
    messageId: string,
    records: EventInput[],
    receivedAt: number,
  ): Promise<void> {
    await receive(
      cabinet.id,
      messageId,
      "EVENT",
      records[0].occurred_at,
      receivedAt,
      { records },
    );
    for (const [index, r] of records.entries()) {
      await db.run(
        `INSERT INTO event_records
           (message_id, record_index, cabinet_id, ward_id_at_event, user_id,
            medication_id, order_id, event_type, quantity, occurred_at,
            received_at, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        messageId,
        index,
        cabinet.id,
        cabinet.wardId,
        r.user_id ?? null,
        r.medication_id ?? null,
        r.order_id ?? null,
        r.event_type,
        r.quantity ?? null,
        r.occurred_at,
        receivedAt,
        JSON.stringify(r.details ?? {}),
      );
      eventCount++;
    }
  }

  async function raiseAlarm(alarm: {
    cabinetId: string | null;
    wardId: string;
    type: string;
    severity: "INFO" | "WARNING" | "CRITICAL";
    raisedAt: number;
    medicationId?: string;
    orderId?: string;
    clearedAt?: number | null;
    acknowledgedBy?: string;
    acknowledgedAt?: number;
    escalatedAt?: number;
  }): Promise<string> {
    const alarmId = `ALM-${pad(nextAlarm++)}`;
    await db.run(
      `INSERT INTO alarms
         (alarm_id, cabinet_id, ward_id, medication_id, order_id, type,
          severity, raised_at, received_at, acknowledged_by,
          acknowledged_at, cleared_at, escalated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      alarmId,
      alarm.cabinetId,
      alarm.wardId,
      alarm.medicationId ?? null,
      alarm.orderId ?? null,
      alarm.type,
      alarm.severity,
      alarm.raisedAt,
      alarm.raisedAt + 1,
      alarm.acknowledgedBy ?? null,
      alarm.acknowledgedAt ?? null,
      alarm.clearedAt ?? null,
      alarm.escalatedAt ?? null,
    );
    alarmCount++;
    return alarmId;
  }

  async function createOrder(
    cabinet: DemoCabinet,
    medicationId: string,
    quantity: number,
    scheduledAt: number,
    status: "SCHEDULED" | "DISPENSED" | "MISSED",
  ): Promise<string> {
    const orderId = `ORD-${nextOrder++}`;
    const createdAt = Math.min(scheduledAt, now) - between(4, 12) * HOUR;
    await db.run(
      `INSERT INTO dose_orders
         (order_id, medication_id, quantity, scheduled_at, ward_id,
          cabinet_id, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      orderId,
      medicationId,
      quantity,
      scheduledAt,
      cabinet.wardId,
      cabinet.id,
      status,
      pharmacist,
      createdAt,
      status === "SCHEDULED" ? createdAt : Math.min(scheduledAt + HOUR, now),
    );
    orderCount++;
    return orderId;
  }

  // --- 35 days of activity at each cabinet ---

  for (const cabinet of CABINETS) {
    const registeredAt = now - cabinet.registeredDaysAgo * DAY;
    const start = Math.max(registeredAt + HOUR, now - HISTORY_DAYS * DAY);
    const end = now - cabinet.lastHeardAgo;
    const outages = (cabinet.outages ?? []).map(([from, to]) => ({
      from: now - from * DAY,
      to: now - to * DAY,
      messageIds: [] as string[],
    }));

    // Drawer D1, D2, ... per medication, starting full.
    const drawers = cabinet.meds.map((medicationId, i) => {
      const m = medById.get(medicationId)!;
      return {
        drawerId: `D${i + 1}`,
        med: m,
        capacity: m.parMin * 3,
        quantity: m.parMin * 3,
        lowAlarm: null as { raisedAt: number } | null,
      };
    });

    let n = 0;
    const nextMessageId = () => `${cabinet.id}-EVT-${pad(++n)}`;
    // Events during an outage are buffered and arrive when it ends.
    const receivedAtFor = (t: number) => {
      const outage = outages.find((o) => t >= o.from && t < o.to);
      return outage ? outage.to + between(5, 40) : t + between(0, 2);
    };
    const record = async (records: EventInput[]) => {
      const messageId = nextMessageId();
      const t = records[0].occurred_at;
      await storeEvent(cabinet, messageId, records, receivedAtFor(t));
      outages.find((o) => t >= o.from && t < o.to)?.messageIds.push(messageId);
    };

    const checkLowStock = async (
      drawer: (typeof drawers)[number],
      t: number,
    ) => {
      if (drawer.quantity < drawer.med.parMin && !drawer.lowAlarm) {
        drawer.lowAlarm = { raisedAt: t };
      }
    };
    const clearLowStock = async (
      drawer: (typeof drawers)[number],
      t: number,
    ) => {
      if (!drawer.lowAlarm) return;
      // Cleared and acknowledged, so it's off the active list (HMS-FR-012).
      await raiseAlarm({
        cabinetId: cabinet.id,
        wardId: cabinet.wardId,
        type: "LOW_STOCK",
        severity: "WARNING",
        raisedAt: drawer.lowAlarm.raisedAt,
        medicationId: drawer.med.id,
        clearedAt: t,
        acknowledgedBy: pick(dispensers),
        acknowledgedAt: Math.min(drawer.lowAlarm.raisedAt + 20 * MINUTE, t),
      });
      drawer.lowAlarm = null;
    };

    // Drawers in lowStock get one last partial restock before the neglect
    // period, then none, so they end the history below par.
    const neglectFrom = now - NEGLECT_DAYS * DAY;
    const neglected = (d: (typeof drawers)[number]) =>
      cabinet.lowStock?.includes(d.med.id) ?? false;

    // Daily restock round at about 10:00 (relative to the start).
    let nextRestock = start + 10 * HOUR;
    let t = start;
    while (true) {
      t += between(40, 200) * MINUTE;
      if (t >= end - 2 * HOUR) break;

      while (nextRestock < t) {
        const restockAt = nextRestock + between(0, 45) * MINUTE;
        const lastRound =
          restockAt <= neglectFrom && restockAt + DAY > neglectFrom;
        const target = (d: (typeof drawers)[number]) =>
          neglected(d) && lastRound ? d.med.parMin + 1 : d.capacity;
        const due = drawers.filter((d) =>
          neglected(d) && restockAt > neglectFrom
            ? false
            : d.quantity < Math.min(d.med.parMin, target(d)),
        );
        if (due.length > 0) {
          const tech = pick(restockers);
          const records: EventInput[] = [
            {
              event_type: "AUTH_SUCCESS",
              occurred_at: restockAt,
              user_id: tech,
            },
          ];
          for (const [i, d] of due.entries()) {
            const added = target(d) - d.quantity;
            d.quantity = target(d);
            records.push({
              event_type: "RESTOCK_COMPLETED",
              occurred_at: restockAt + 30 * (i + 1),
              user_id: tech,
              medication_id: d.med.id,
              quantity: added,
              details: { drawer_id: d.drawerId },
            });
            if (d.quantity >= d.med.parMin) {
              await clearLowStock(d, restockAt + 30 * (i + 1));
            }
          }
          await record(records);
        }
        nextRestock += DAY;
      }

      const roll = random();
      const user = pick(dispensers);
      const tx = `TX-${cabinet.id}-${pad(n + 1)}`;

      if (roll < 0.78) {
        // A dispense: sign in, request, open drawer, take medication.
        // During the neglect period the low drawers are used more often,
        // down to LOW_STOCK_FLOOR, so they end low but not empty.
        const low = drawers.filter(
          (d) => neglected(d) && d.quantity > LOW_STOCK_FLOOR,
        );
        const others = drawers.filter(
          (d) => !(neglected(d) && t > neglectFrom),
        );
        const drawer =
          low.length > 0 && t > neglectFrom && random() < 0.5
            ? pick(low)
            : pick(others);
        const quantity = Math.min(
          between(1, drawer.med.maxDispense),
          drawer.quantity,
        );
        const base = { user_id: user, medication_id: drawer.med.id };
        if (quantity === 0) {
          await record([
            { event_type: "AUTH_SUCCESS", occurred_at: t, user_id: user },
            {
              ...base,
              event_type: "DISPENSE_DENIED",
              occurred_at: t + 20,
              details: { transaction_id: tx, reason: "OUT_OF_STOCK" },
            },
          ]);
          continue;
        }
        // Recent dispenses are tied to dose orders.
        const orderId =
          t > now - 2 * DAY && random() < 0.6
            ? await createOrder(
                cabinet,
                drawer.med.id,
                quantity,
                t - between(0, 25) * MINUTE,
                "DISPENSED",
              )
            : undefined;
        drawer.quantity -= quantity;
        const details = { transaction_id: tx, drawer_id: drawer.drawerId };
        await record([
          { event_type: "AUTH_SUCCESS", occurred_at: t, user_id: user },
          {
            ...base,
            event_type: "DISPENSE_GRANTED",
            occurred_at: t + 15,
            order_id: orderId,
            quantity,
            details,
          },
          {
            ...base,
            event_type: "DISPENSE_COMPLETED",
            occurred_at: t + between(30, 90),
            order_id: orderId,
            quantity,
            details,
          },
        ]);
        await checkLowStock(drawer, t + 90);
      } else if (roll < 0.82) {
        // Unused controlled dose wasted, with a witness.
        const drawer = pick(drawers.filter((d) => d.med.controlled));
        if (!drawer) continue;
        await record([
          {
            event_type: "WASTE_COMPLETED",
            occurred_at: t,
            user_id: user,
            medication_id: drawer.med.id,
            quantity: 1,
            details: {
              transaction_id: tx,
              drawer_id: drawer.drawerId,
              witness_user_id: pick(witnesses),
            },
          },
        ]);
      } else if (roll < 0.87) {
        // Unopened dose returned to its drawer.
        const drawer = pick(drawers);
        drawer.quantity += 1;
        await record([
          {
            event_type: "RETURN_COMPLETED",
            occurred_at: t,
            user_id: user,
            medication_id: drawer.med.id,
            quantity: 1,
            details: { transaction_id: tx, drawer_id: drawer.drawerId },
          },
        ]);
      } else if (roll < 0.91) {
        // A badge the cabinet doesn't know.
        await record([
          {
            event_type: "AUTH_FAILED",
            occurred_at: t,
            details: {
              attempted_badge: `B-${between(9000, 9999)}`,
              reason: "UNKNOWN_BADGE",
            },
          },
        ]);
      }
    }

    // Drawers still low at the end keep an active LOW_STOCK alarm.
    for (const d of drawers) {
      if (d.lowAlarm && !cabinet.retiredDaysAgo) {
        await raiseAlarm({
          cabinetId: cabinet.id,
          wardId: cabinet.wardId,
          type: "LOW_STOCK",
          severity: "WARNING",
          raisedAt: d.lowAlarm.raisedAt,
          medicationId: d.med.id,
        });
      } else if (d.lowAlarm) {
        await clearLowStock(d, end);
      }
    }

    // Each outage ends with a SYNC_BATCH holding what was buffered, plus an
    // ADC_OFFLINE alarm the HMS raised and cleared.
    for (const [i, outage] of outages.entries()) {
      const batchId = `${cabinet.id}-BATCH-${i + 1}`;
      const batchMessageId = `${cabinet.id}-SYNC-${pad(i + 1)}`;
      await receive(
        cabinet.id,
        batchMessageId,
        "SYNC_BATCH",
        outage.to,
        outage.to + 5,
        { batch_id: batchId, message_ids: outage.messageIds },
      );
      await db.run(
        `INSERT INTO sync_batches
           (cabinet_id, batch_id, batch_message_id, message_count,
            committed_at)
         VALUES (?, ?, ?, ?, ?)`,
        cabinet.id,
        batchId,
        batchMessageId,
        outage.messageIds.length,
        outage.to + 5,
      );
      await raiseAlarm({
        cabinetId: cabinet.id,
        wardId: cabinet.wardId,
        type: "ADC_OFFLINE",
        severity: "CRITICAL",
        raisedAt: outage.from + 30,
        clearedAt: outage.to,
        acknowledgedBy: userId("chargenurse.dubois"),
        acknowledgedAt: outage.from + 8 * MINUTE,
      });
    }

    // Latest status and inventory, as the cabinet last reported them.
    await receive(
      cabinet.id,
      `${cabinet.id}-STATUS-${pad(1)}`,
      "STATUS",
      end - MINUTE,
      end - MINUTE,
      {
        mode: cabinet.mode,
        health: { temperature_c: 21 + between(0, 30) / 10, door: "CLOSED" },
      },
    );
    const inventoryMessageId = `${cabinet.id}-INV-${pad(1)}`;
    await receive(
      cabinet.id,
      inventoryMessageId,
      "INVENTORY",
      end - 30,
      end - 30,
      {
        drawers: drawers.map((d) => ({
          drawer_id: d.drawerId,
          medication_id: d.med.id,
          quantity: d.quantity,
        })),
      },
    );
    for (const d of drawers) {
      await db.run(
        `INSERT INTO inventory
           (cabinet_id, drawer_id, medication_id, quantity, observed_at,
            received_at, source_message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        cabinet.id,
        d.drawerId,
        d.med.id,
        d.quantity,
        end - 30,
        end - 30,
        inventoryMessageId,
      );
    }

    const online = cabinet.connection !== "OFFLINE";
    await db.run(
      `INSERT INTO cabinet_status
         (cabinet_id, connection_state, mode, last_valid_message_at,
          last_status_at, offline_since, sync_state)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      cabinet.id,
      cabinet.connection,
      cabinet.mode,
      end,
      end - MINUTE,
      // Marked Offline after N_MISS heartbeats (3 x 10 s) went missing.
      online ? null : end + 30,
      online ? "CURRENT" : "PENDING",
    );

    // Scheduled doses for the next 12 hours.
    if (!cabinet.retiredDaysAgo && cabinet.connection === "ONLINE") {
      for (let i = 0; i < 2; i++) {
        const m = medById.get(pick(cabinet.meds))!;
        await createOrder(
          cabinet,
          m.id,
          between(1, m.maxDispense),
          now + between(1, 12) * HOUR,
          "SCHEDULED",
        );
      }
    }
  }

  // --- Scripted situations for the demo ---

  const cabinet = (id: string) => CABINETS.find((c) => c.id === id)!;

  // ADC-4B-02 went silent 2 hours ago.
  const ward4b = cabinet("ADC-4B-02");
  await raiseAlarm({
    cabinetId: ward4b.id,
    wardId: ward4b.wardId,
    type: "ADC_OFFLINE",
    severity: "CRITICAL",
    raisedAt: now - ward4b.lastHeardAgo + 30,
  });

  // ADC-SURG-01: a drawer left open, so the cabinet went into Fault mode.
  // Nobody acknowledged it, so it was escalated.
  const surg = cabinet("ADC-SURG-01");
  const faultAt = now - 25 * MINUTE;
  await storeEvent(
    surg,
    `${surg.id}-EVT-FAULT-1`,
    [
      {
        event_type: "FAULT_DETECTED",
        occurred_at: faultAt,
        details: { fault: "DRAWER_OPEN_TIMEOUT", drawer_id: "D3" },
      },
      {
        event_type: "MODE_CHANGED",
        occurred_at: faultAt + 1,
        details: { from: "NORMAL", to: "FAULT" },
      },
    ],
    faultAt + 1,
  );
  await receive(surg.id, `${surg.id}-ALM-1`, "ALARM", faultAt, faultAt + 1, {
    alarm_id: "ALM-SURG01-DRAWER",
    type: "DRAWER_OPEN_TIMEOUT",
    severity: "CRITICAL",
  });
  await raiseAlarm({
    cabinetId: surg.id,
    wardId: surg.wardId,
    type: "DRAWER_OPEN_TIMEOUT",
    severity: "CRITICAL",
    raisedAt: faultAt,
    escalatedAt: faultAt + 10 * MINUTE,
  });

  // ADC-ED-01: repeated failed badge scans, acknowledged by the charge nurse.
  const ed = cabinet("ADC-ED-01");
  const failedAt = now - 40 * MINUTE;
  await storeEvent(
    ed,
    `${ed.id}-EVT-AUTH-1`,
    [0, 1, 2].map((i) => ({
      event_type: "AUTH_FAILED",
      occurred_at: failedAt + i * 20,
      details: { attempted_badge: "B-9417", reason: "UNKNOWN_BADGE" },
    })),
    failedAt + 41,
  );
  await raiseAlarm({
    cabinetId: ed.id,
    wardId: ed.wardId,
    type: "REPEATED_FAILED_LOGIN",
    severity: "WARNING",
    raisedAt: failedAt + 40,
    acknowledgedBy: userId("chargenurse.dubois"),
    acknowledgedAt: now - 30 * MINUTE,
  });

  // ADC-ED-02: put into Maintenance mode by the maintenance technician.
  const ed2 = cabinet("ADC-ED-02");
  await storeEvent(
    ed2,
    `${ed2.id}-EVT-MODE-1`,
    [
      {
        event_type: "MODE_CHANGED",
        occurred_at: now - HOUR,
        user_id: userId("demo.maintenance"),
        details: {
          from: "NORMAL",
          to: "MAINTENANCE",
          reason: "Drawer 2 lock service",
        },
      },
    ],
    now - HOUR + 1,
  );

  // ADC-ICU-01: a scheduled dose that wasn't taken out in time.
  const icu = cabinet("ADC-ICU-01");
  const missedOrder = await createOrder(
    icu,
    "MED-HEP",
    1,
    now - 80 * MINUTE,
    "MISSED",
  );
  await raiseAlarm({
    cabinetId: icu.id,
    wardId: icu.wardId,
    type: "MISSED_DOSE",
    severity: "WARNING",
    raisedAt: now - 50 * MINUTE,
    medicationId: "MED-HEP",
    orderId: missedOrder,
  });

  // --- Configuration versions sent to the ADCs ---

  const medicationsPayload = (version: number) =>
    MEDICATIONS.map((m) => ({
      medication_id: m.id,
      name: m.name,
      // Version 2 raised the fentanyl par level from 8 to 10.
      par_min: version === 1 && m.id === "MED-FENT" ? 8 : m.parMin,
      max_dispense: m.maxDispense,
    }));
  const usersPayload = STAFF.map((s) => ({
    user_id: userId(s.username),
    badge_id: s.badgeId,
    role: s.role,
  }));
  const configs = [
    {
      type: "AUTHORIZED_USERS",
      version: 1,
      at: now - 60 * DAY,
      payload: usersPayload,
    },
    {
      type: "MEDICATIONS",
      version: 1,
      at: now - 60 * DAY,
      payload: medicationsPayload(1),
    },
    {
      type: "MEDICATIONS",
      version: 2,
      at: now - 2 * DAY,
      payload: medicationsPayload(2),
    },
  ];
  const configIds = new Map<string, number>();
  for (const c of configs) {
    const result = await db.run(
      `INSERT INTO configuration_versions
         (config_type, version, payload_json, created_by, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      c.type,
      c.version,
      JSON.stringify(c.payload),
      itAdmin,
      c.at,
    );
    configIds.set(`${c.type}-${c.version}`, result.lastID!);
  }

  for (const c of CABINETS.filter((c) => !c.retiredDaysAgo)) {
    const registeredAt = now - c.registeredDaysAgo * DAY;
    await db.run(
      `INSERT INTO cabinet_config_state
         (cabinet_id, config_type, desired_config_id,
          acknowledged_config_id, acknowledged_at)
       VALUES (?, 'AUTHORIZED_USERS', ?, ?, ?)`,
      c.id,
      configIds.get("AUTHORIZED_USERS-1"),
      configIds.get("AUTHORIZED_USERS-1"),
      registeredAt + 60,
    );
    const acked = c.staleConfig ? "MEDICATIONS-1" : "MEDICATIONS-2";
    await db.run(
      `INSERT INTO cabinet_config_state
         (cabinet_id, config_type, desired_config_id,
          acknowledged_config_id, acknowledged_at)
       VALUES (?, 'MEDICATIONS', ?, ?, ?)`,
      c.id,
      configIds.get("MEDICATIONS-2"),
      configIds.get(acked),
      c.staleConfig ? registeredAt + 60 : now - 2 * DAY + between(5, 60),
    );
  }

  // --- HMS sign-ins over the last few weeks ---

  const hmsUsers = [
    "demo.pharmacist",
    "pharmacist.ali",
    "demo.itadmin",
    "demo.manager",
  ];
  for (let day = HISTORY_DAYS; day >= 1; day--) {
    const at = now - day * DAY + between(8, 16) * HOUR;
    await logAction(db, {
      userId: userId(pick(hmsUsers)),
      action: "LOGIN",
      targetType: "SESSION",
      outcome: "SUCCESS",
      now: at,
    });
  }
  await logAction(db, {
    attemptedUsername: "admin",
    action: "LOGIN_FAILED",
    targetType: "SESSION",
    outcome: "FAILED",
    details: { reason: "UNKNOWN_USER" },
    now: now - 3 * DAY,
  });

  return {
    wards: WARDS.length,
    medications: MEDICATIONS.length,
    "staff accounts": STAFF.length,
    "demo accounts": 7,
    cabinets: CABINETS.length,
    messages: messageCount,
    "event records": eventCount,
    alarms: alarmCount,
    "dose orders": orderCount,
  };
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
