/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: The HMS roles and the functions each one may use, taken from the
 * HMS requirements document (stakeholders SH01-SH07 and the functional
 * requirements). This is the single list the permission checks use and the
 * login page's role help shows, so the two always agree. Nothing here
 * needs the server, so browser code can import it.
 */

// The HMS user types, in stakeholder order. Patients (SH08) and regulatory
// bodies (SH09) don't use the HMS.
export const ROLES = [
  { code: "NURSE", name: "Nurse" }, // SH01
  { code: "CHARGE_NURSE", name: "Charge Nurse" }, // SH02
  { code: "PHARMACY_TECHNICIAN", name: "Pharmacy Technician" }, // SH03
  { code: "PHARMACIST", name: "Pharmacist" }, // SH04
  { code: "MAINTENANCE_TECHNICIAN", name: "Maintenance Technician" }, // SH05
  { code: "IT_ADMIN", name: "IT Admin" }, // SH06
  { code: "HOSPITAL_MANAGER", name: "Hospital Manager" }, // SH07
] as const;

export type RoleCode = (typeof ROLES)[number]["code"];

const EVERY_ROLE: readonly RoleCode[] = ROLES.map((role) => role.code);

type HmsFunction = {
  label: string;
  roles: readonly RoleCode[];
  // false for functions the requirements call for that aren't built yet.
  // Not shown to users; the permission test checks every built function.
  available: boolean;
  // Where the requirements document sets who may use it.
  source: string;
};

export const FUNCTIONS = {
  VIEW_DASHBOARD: {
    label: "View the dashboard: ADC status, system status and active alarms",
    roles: EVERY_ROLE,
    available: true,
    source: "HMS-FR-004, HMS-FR-011",
  },
  VIEW_REGISTRY: {
    label: "View the ADC registry",
    roles: EVERY_ROLE,
    available: true,
    source: "HMS-FR-017",
  },
  SEARCH_HISTORY: {
    label: "Search the history of ADC events and user actions",
    roles: ["PHARMACIST"],
    available: true,
    source: "HMS-FR-005, SH04",
  },
  EDIT_REGISTRY: {
    label: "Register, move and retire ADCs",
    roles: ["IT_ADMIN"],
    available: true,
    source: "HMS-FR-017, SH06",
  },
  ACKNOWLEDGE_ALARMS: {
    label: "Acknowledge alarms",
    roles: ["NURSE", "CHARGE_NURSE"],
    available: false,
    source: "HMS-FR-012, SH02, SH03",
  },
  RECEIVE_ESCALATIONS: {
    label: "Receive escalated critical alarms",
    roles: ["CHARGE_NURSE"],
    available: false,
    source: "HMS-FR-013",
  },
  VIEW_DOSE_ORDERS: {
    label: "View dose orders and missed doses",
    roles: ["NURSE", "CHARGE_NURSE", "PHARMACIST"],
    available: false,
    source: "HMS-FR-009, US-HMS-08",
  },
  MANAGE_DOSE_ORDERS: {
    label: "Create, change and cancel dose orders",
    roles: ["PHARMACIST"],
    available: false,
    source: "HMS-FR-020",
  },
  VIEW_INVENTORY: {
    label: "View inventory and cabinets that need restocking",
    roles: ["PHARMACY_TECHNICIAN", "PHARMACIST"],
    available: false,
    source: "HMS-FR-010, SH03, SH04",
  },
  INVENTORY_REPORTS: {
    label: "Generate inventory reports",
    roles: ["PHARMACIST"],
    available: false,
    source: "HMS-FR-001",
  },
  VIEW_FAULTS: {
    label: "Investigate cabinet faults and maintenance modes",
    roles: ["MAINTENANCE_TECHNICIAN"],
    available: false,
    source: "SH05",
  },
  MANAGE_ACCOUNTS: {
    label: "Create, edit and disable user accounts, and assign roles",
    roles: ["IT_ADMIN"],
    available: false,
    source: "HMS-FR-008",
  },
  DISTRIBUTE_CONFIG: {
    label:
      "Change ADC user and medication settings, and check each ADC is up to date",
    roles: ["IT_ADMIN"],
    available: false,
    source: "HMS-FR-014",
  },
} satisfies Record<string, HmsFunction>;

export type FunctionCode = keyof typeof FUNCTIONS;

export function roleCan(role: string, fn: FunctionCode): boolean {
  return (FUNCTIONS[fn].roles as readonly string[]).includes(role);
}

// "IT_ADMIN" -> "IT Admin"; unknown roles are shown in plain words.
export function roleName(role: string): string {
  const known = ROLES.find((r) => r.code === role);
  if (known) return known.name;
  const words = role.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
