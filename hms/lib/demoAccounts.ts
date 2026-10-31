/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: One test account for each HMS user type, for demonstrating the
 * project. When config.demoAccounts is on, they are created at startup and
 * their passwords are shown on the login page. Turn it off (by setting
 * HMS_DEMO_ACCOUNTS=false) for anything other than a demo.
 */

import { config } from "../conf/config";
import { createUser } from "./auth";
import { getDb } from "./db";

export type DemoAccount = {
  // Shown on the login page.
  label: string;
  username: string;
  password: string;
  role: string;
};

// One per HMS user type, in the same order as conf/roles.ts.
export const DEMO_ACCOUNTS: DemoAccount[] = [
  {
    label: "Nurse",
    username: "demo.nurse",
    password: "Demo-Nurse-2026",
    role: "NURSE",
  },
  {
    label: "Charge Nurse",
    username: "demo.chargenurse",
    password: "Demo-ChargeNurse-2026",
    role: "CHARGE_NURSE",
  },
  {
    label: "Pharmacy Technician",
    username: "demo.pharmtech",
    password: "Demo-PharmTech-2026",
    role: "PHARMACY_TECHNICIAN",
  },
  {
    label: "Pharmacist",
    username: "demo.pharmacist",
    password: "Demo-Pharmacist-2026",
    role: "PHARMACIST",
  },
  {
    label: "Maintenance Technician",
    username: "demo.maintenance",
    password: "Demo-Maintenance-2026",
    role: "MAINTENANCE_TECHNICIAN",
  },
  {
    label: "IT Admin",
    username: "demo.itadmin",
    password: "Demo-ITAdmin-2026",
    role: "IT_ADMIN",
  },
  {
    label: "Hospital Manager",
    username: "demo.manager",
    password: "Demo-Manager-2026",
    role: "HOSPITAL_MANAGER",
  },
];

// The accounts to list on the login page, or none when demos are off.
export function getDemoAccounts(): DemoAccount[] {
  return config.demoAccounts ? DEMO_ACCOUNTS : [];
}

// Creates any demo account that doesn't exist yet. Existing accounts are
// left as they are. Does nothing when demos are off.
export async function ensureDemoAccounts(): Promise<void> {
  if (!config.demoAccounts) return;
  const db = await getDb();
  for (const account of DEMO_ACCOUNTS) {
    const exists = await db.get(
      "SELECT 1 FROM users WHERE username = ? COLLATE NOCASE",
      account.username,
    );
    if (exists) continue;
    await createUser(account);
    console.log(`[demo] created ${account.username} (${account.role})`);
  }
}
