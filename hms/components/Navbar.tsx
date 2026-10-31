/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Top navigation bar with the page links and the signed-in user's
 * menu. Signed-out visitors (on the login page) see only the logo.
 */

"use client";

import Link from "next/link";
import { signOut } from "@/app/login/actions";

import {
  ChevronDownIcon,
  LogOutIcon,
  SettingsIcon,
  UserIcon,
  ClockIcon,
} from "lucide-react";

import {
  NavigationMenu,
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
  navigationMenuTriggerStyle,
} from "@/components/ui/navigation-menu";

import Image from "next/image";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";

export type NavbarUser = {
  username: string;
  role: string;
  // Unix seconds.
  signedInAt: number;
};

type NavbarProps = {
  // undefined while the session is still loading, null when signed out.
  user?: NavbarUser | null;
};

export function Navbar({ user }: NavbarProps) {
  return (
    <header className="h-24 flex items-center px-4 border-b shrink-0">
      <NavigationMenu>
        <NavigationMenuList>
          <NavigationMenuItem>
            <Link href="/">
              <Image
                src="/logo.png"
                alt="Logo"
                width={90}
                height={90}
                priority
              />
            </Link>
          </NavigationMenuItem>
          {user !== null && (
            <>
              <NavigationMenuItem>
                <NavigationMenuLink
                  className={navigationMenuTriggerStyle()}
                  render={<Link href="/">Dashboard</Link>}
                />
              </NavigationMenuItem>
              <NavigationMenuItem>
                <NavigationMenuLink
                  className={navigationMenuTriggerStyle()}
                  render={<Link href="/cabinets">Cabinets</Link>}
                />
              </NavigationMenuItem>
              <NavigationMenuItem>
                <NavigationMenuLink
                  className={navigationMenuTriggerStyle()}
                  render={<Link href="/alarms">Alarms</Link>}
                />
              </NavigationMenuItem>
              <NavigationMenuItem>
                <NavigationMenuLink
                  className={navigationMenuTriggerStyle()}
                  render={<Link href="/dose-orders">Dose Orders</Link>}
                />
              </NavigationMenuItem>
              <NavigationMenuItem>
                <NavigationMenuLink
                  className={navigationMenuTriggerStyle()}
                  render={
                    <Link href="/reports-and-history">Reports & History</Link>
                  }
                />
              </NavigationMenuItem>
              <NavigationMenuItem>
                <NavigationMenuLink
                  className={navigationMenuTriggerStyle()}
                  render={<Link href="/admin">Administration</Link>}
                />
              </NavigationMenuItem>
            </>
          )}
        </NavigationMenuList>
      </NavigationMenu>
      {user && (
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={`Open the menu for ${user.username}`}
            className="group ml-auto mr-10 rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-[#2653D8] data-popup-open:bg-muted"
          >
            <div className="flex p-3 transition-colors duration-500 hover:bg-gray-100 rounded-xs">
              <div className="flex flex-col text-right justify-center mr-3">
                <div className="text-base font-bold text-[#2653D8]">
                  {user.username}
                </div>
                <div className="text-sm font-light">
                  {formatRole(user.role)}
                </div>
              </div>
              <div className="relative w-14 aspect-square overflow-hidden rounded-xs">
                <Image
                  src="/default_pfp.jpg"
                  alt="Default user profile pic"
                  fill
                  className="object-cover"
                />
              </div>
              <ChevronDownIcon
                aria-hidden="true"
                className="ml-2 size-4 self-center transition-transform group-data-popup-open:rotate-180"
              />
            </div>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            sideOffset={8}
            className="w-56 max-w-(--available-width)"
          >
            <DropdownMenuItem disabled>
              <ClockIcon aria-hidden="true" className="size-4" />
              Signed in at {formatClock(user.signedInAt)}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem render={<Link href="/profile" />}>
              <UserIcon aria-hidden="true" className="size-4" />
              Profile
            </DropdownMenuItem>
            <DropdownMenuItem render={<Link href="/settings" />}>
              <SettingsIcon aria-hidden="true" className="size-4" />
              Settings
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => void signOut()}
              variant="destructive"
            >
              <LogOutIcon aria-hidden="true" className="size-4" />
              Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </header>
  );
}

// "IT_ADMIN" -> "It admin" would be wrong, so known roles get their names.
const ROLE_NAMES: Record<string, string> = {
  IT_ADMIN: "IT Admin",
  PHARMACIST: "Pharmacist",
  NURSE: "Nurse",
  CHARGE_NURSE: "Charge Nurse",
  HOSPITAL_MANAGER: "Hospital Manager",
};

function formatRole(role: string): string {
  if (ROLE_NAMES[role]) return ROLE_NAMES[role];
  const words = role.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function formatClock(seconds: number): string {
  return new Date(seconds * 1000).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}
