"use client"

import * as React from "react";
import Link from "next/link";

import {
    CircleAlertIcon,
    CircleCheckIcon,
    CircleDashedIcon
} from "lucide-react";


import { 
    NavigationMenu,
    NavigationMenuContent,
    NavigationMenuItem,
    NavigationMenuLink,
    NavigationMenuList, 
    NavigationMenuTrigger,
    navigationMenuTriggerStyle,
 } from "@/components/ui/navigation-menu";

import Image from "next/image";

const components: { title: string; href: string; description: string}[] = [
    {
        title: "Alert Dialog",
        href: "/",
        description: "A modal dialog that interrupts the user with important content and expects a response."
    }
]

export function Navbar() { 
    return( 
        <header className="h-24 flex items-center px-4 border-b shrink-0">
            <NavigationMenu>
                <NavigationMenuList>
                    <NavigationMenuItem>
                        <Link href="/">
                            <Image src="/logo.png" alt="Logo" width={90} height={90} priority />
                        </Link>
                    </NavigationMenuItem>
                   <NavigationMenuItem>
                        <NavigationMenuLink className={navigationMenuTriggerStyle()} render={<Link href="/docs">Dashboard</Link>} />
                    </NavigationMenuItem>
                    <NavigationMenuItem>
                        <NavigationMenuLink className={navigationMenuTriggerStyle()} render={<Link href="/docs">Cabinets</Link>} />
                    </NavigationMenuItem>
                    <NavigationMenuItem>
                        <NavigationMenuLink className={navigationMenuTriggerStyle()} render={<Link href="/docs">Alarms</Link>} />
                    </NavigationMenuItem>
                    <NavigationMenuItem>
                        <NavigationMenuLink className={navigationMenuTriggerStyle()} render={<Link href="/docs">Dose Orders</Link>} />
                    </NavigationMenuItem>
                    <NavigationMenuItem>
                        <NavigationMenuLink className={navigationMenuTriggerStyle()} render={<Link href="/docs">Reports & History</Link>} />
                    </NavigationMenuItem>
                    <NavigationMenuItem>
                        <NavigationMenuLink className={navigationMenuTriggerStyle()} render={<Link href="/docs">Administration</Link>} />
                    </NavigationMenuItem>
                </NavigationMenuList>
            </NavigationMenu>
            <button className="ml-auto mr-10">
                <div className="flex p-3 transition-colors duration-500 hover:bg-gray-100 rounded-xs">
                    <div className="flex flex-col text-right justify-center mr-3">
                        <div className="text-base font-bold text-[#2653D8]">Jane Doe</div>
                        <div className="text-sm font-light">Admin</div>
                    </div>
                    <div className="relative w-14 aspect-square overflow-hidden rounded-xs">
                        <Image src="/default_pfp.jpg" alt="Default user profile pic" fill className="object-cover" />
                    </div>
                </div>
            </button>
        </header>
    );
}
function ListItem({
  title,
  children,
  href,
  ...props
}: React.ComponentPropsWithoutRef<"li"> & { href: string }) {
  return (
    <li {...props}>
      <NavigationMenuLink render={<Link href={href}><div className="flex flex-col gap-1 text-sm">
          <div className="leading-none font-medium">{title}</div>
          <div className="line-clamp-2 text-muted-foreground">{children}</div>
        </div></Link>} />
    </li>
  )
}