import Image from "next/image";
import {
  NavigationMenu,
  NavigationMenuLink, 
  NavigationMenuItem,
  NavigationMenuList,
  navigationMenuTriggerStyle
} from "@/components/ui/navigation-menu";

import Link from "next/link";

export default function Home() {
  return (
    <div>
      <NavigationMenu className="borber-b w-full max-w-full justify-between px-6 py-6">
        <div className="font-bold text-lg">
          Image here! 
        </div>
        <NavigationMenuList>

        </NavigationMenuList>
      </NavigationMenu>
    </div>
  );
}
