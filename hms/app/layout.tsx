/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Root layout for every page. Loads the fonts and global styles,
 * sets the page metadata, and renders the navbar above page content. Also
 * tracks user input for signed-in users so idle sessions lock.
 */

import type { Metadata } from "next";
import {
  Geist,
  Geist_Mono,
  Open_Sans,
  Playfair_Display,
} from "next/font/google";
import "./globals.css";
import { Suspense } from "react";
import { cn } from "@/lib/utils";
import { Navbar } from "@/components/Navbar";
import { SessionActivity } from "@/components/SessionActivity";
import { getCurrentUser } from "@/lib/accounts/session";

const playfairDisplayHeading = Playfair_Display({
  subsets: ["latin"],
  variable: "--font-heading",
});

const openSans = Open_Sans({ subsets: ["latin"], variable: "--font-sans" });

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});
export const metadata: Metadata = {
  title: "HOSPI - Hospital Management System",
  description: "Management system for Hospital ADCs",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={cn(
        "h-full",
        "antialiased",
        geistSans.variable,
        geistMono.variable,
        "font-sans",
        openSans.variable,
        playfairDisplayHeading.variable,
      )}
    >
      <body className="min-h-full flex flex-col">
        {/* The session is read per request, so the bar streams in. */}
        <Suspense fallback={<Navbar />}>
          <SignedInNavbar />
        </Suspense>
        {children}
      </body>
    </html>
  );
}

async function SignedInNavbar() {
  const user = await getCurrentUser().catch(() => null);
  return (
    <>
      <Navbar
        user={
          user && {
            username: user.username,
            role: user.role,
            signedInAt: user.signedInAt,
          }
        }
      />
      {user && <SessionActivity />}
    </>
  );
}
