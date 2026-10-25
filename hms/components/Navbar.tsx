"use client";

import Link from "next/link";

import {
  ChevronDownIcon,
  LogOutIcon,
  SettingsIcon,
  UserIcon,
  ChartColumnIncreasingIcon,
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

type NavbarProps = {
  onProfile?: () => void;
  onSettings?: () => void;
  onSignOut?: () => void;
};

export function Navbar({ onProfile, onSettings, onSignOut }: NavbarProps = {}) {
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
        </NavigationMenuList>
      </NavigationMenu>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label="Open user profile menu"
          className="group ml-auto mr-10 rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-[#2653D8] data-popup-open:bg-muted"
        >
          <div className="flex p-3 transition-colors duration-500 hover:bg-gray-100 rounded-xs">
            <div className="flex flex-col text-right justify-center mr-3">
              <div className="text-base font-bold text-[#2653D8]">Jane Doe</div>
              <div className="text-sm font-light">Admin</div>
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
          <DropdownMenuItem disabled={!onProfile} onClick={onProfile}>
            <ChartColumnIncreasingIcon />
            Logged In For: 1H 45S
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            render={<Link href="/profile" />}
            onClick={onProfile}
          >
            <UserIcon aria-hidden="true" className="size-4" />
            Profile
          </DropdownMenuItem>
          <DropdownMenuItem
            render={<Link href="/settings" />}
            onClick={onSettings}
          >
            <SettingsIcon aria-hidden="true" className="size-4" />
            Settings
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={!onSignOut}
            onClick={onSignOut}
            variant="destructive"
          >
            <LogOutIcon aria-hidden="true" className="size-4" />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </header>
  );
}
