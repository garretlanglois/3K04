/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: The "?" button on the login box. Opens a popup showing which
 * HMS functions each role can use, from the HMS requirements, read from
 * conf/roles.ts (the same list the permission checks use).
 */

"use client";

import { Popover } from "@base-ui/react/popover";
import {
  BellRingIcon,
  CalendarClockIcon,
  CalendarCogIcon,
  CheckIcon,
  CircleHelpIcon,
  ClipboardListIcon,
  FileTextIcon,
  HistoryIcon,
  LayoutDashboardIcon,
  PackageIcon,
  SirenIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
  UserCogIcon,
  StarIcon,
  WrenchIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { T_HMS_SESSION_SECONDS } from "@/conf/constants";
import { FUNCTIONS, ROLES, roleCan, type FunctionCode } from "@/conf/roles";

export function RoleHelp() {
  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label="What can each role do?"
        className="rounded-full p-1 text-black outline-none hover:bg-black/10 focus-visible:ring-2 focus-visible:ring-[#2653D8] data-popup-open:bg-black/10"
      >
        <CircleHelpIcon aria-hidden="true" className="size-6" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="end"
          sideOffset={8}
          className="z-50"
        >
          <Popover.Popup className="max-h-(--available-height) max-w-[calc(100vw-2rem)] overflow-y-auto border-2 border-black bg-white p-4 text-black shadow-lg outline-none">
            <div className="mb-3 flex items-start justify-between gap-6">
              <div>
                <Popover.Title className="font-semibold">
                  What each role can do
                </Popover.Title>
                <Popover.Description className="text-xs">
                  Your role is set on your account and shown in the top bar
                  after you sign in.
                </Popover.Description>
              </div>
              <Popover.Close
                aria-label="Close"
                className="p-1 outline-none hover:bg-black/10 focus-visible:ring-2 focus-visible:ring-[#2653D8]"
              >
                <XIcon aria-hidden="true" className="size-4" />
              </Popover.Close>
            </div>

            <div className="overflow-x-auto">
              <table className="text-left text-sm">
                <thead>
                  <tr className="border-b-2 border-black">
                    <th scope="col" className="py-2 pr-4">
                      Function
                    </th>
                    {ROLES.map((role) => (
                      <th
                        key={role.code}
                        scope="col"
                        className="w-20 px-1 py-2 text-center align-bottom text-xs leading-tight"
                      >
                        {role.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {(Object.keys(FUNCTIONS) as FunctionCode[]).map((code) => (
                    <FunctionRow key={code} code={code} />
                  ))}
                </tbody>
              </table>
            </div>

            <p className="mt-3 text-xs">
              <NotBuiltStar /> Not built yet.
            </p>
            <p className="mt-1 max-w-xl text-xs">
              Every role must sign in, and sessions lock after{" "}
              {T_HMS_SESSION_SECONDS / 60} minutes without activity. Attempts to
              use a function a role doesn&apos;t have are refused and logged.
            </p>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

// A small icon for each function. Typed against the function list, so a
// new function without an icon fails the type check.
const FUNCTION_ICONS: Record<FunctionCode, LucideIcon> = {
  VIEW_DASHBOARD: LayoutDashboardIcon,
  VIEW_REGISTRY: ClipboardListIcon,
  SEARCH_HISTORY: HistoryIcon,
  EDIT_REGISTRY: SquarePenIcon,
  ACKNOWLEDGE_ALARMS: BellRingIcon,
  RECEIVE_ESCALATIONS: SirenIcon,
  VIEW_DOSE_ORDERS: CalendarClockIcon,
  MANAGE_DOSE_ORDERS: CalendarCogIcon,
  VIEW_INVENTORY: PackageIcon,
  INVENTORY_REPORTS: FileTextIcon,
  VIEW_FAULTS: WrenchIcon,
  MANAGE_ACCOUNTS: UserCogIcon,
  DISTRIBUTE_CONFIG: SlidersHorizontalIcon,
};

// One function, with a mark for each role that can use it.
function FunctionRow({ code }: { code: FunctionCode }) {
  const Icon = FUNCTION_ICONS[code];
  return (
    <tr className="border-b border-black/20">
      <th scope="row" className="max-w-72 py-2 pr-4 font-normal">
        <span className="flex items-start gap-2">
          <Icon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-black"
          />
          <FunctionLabel code={code} />
        </span>
      </th>
      {ROLES.map((role) => (
        <td key={role.code} className="px-1 py-2 text-center">
          {roleCan(role.code, code) ? (
            <CheckIcon
              aria-label="Allowed"
              className="mx-auto size-4 text-green-700"
            />
          ) : (
            <span aria-label="Not allowed" className="text-black/30">
              —
            </span>
          )}
        </td>
      ))}
    </tr>
  );
}

// The function's name, with a star after it if it isn't built yet. The
// star stays on the same line as the last word.
function FunctionLabel({ code }: { code: FunctionCode }) {
  const { label, available } = FUNCTIONS[code];
  if (available) return <span>{label}</span>;
  const split = label.lastIndexOf(" ");
  return (
    <span>
      {label.slice(0, split + 1)}
      <span className="whitespace-nowrap">
        {label.slice(split + 1)}
        <NotBuiltStar />
      </span>
    </span>
  );
}

// Marks a function that the requirements call for but isn't built yet.
function NotBuiltStar() {
  return (
    <StarIcon
      role="img"
      aria-label="Not built yet"
      className="ml-1 inline size-3 -translate-y-px fill-red-600 align-middle text-red-700"
    />
  );
}
