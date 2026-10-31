/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Reloads the current page's server data on an interval, so the
 * dashboard shows changes without a manual reload.
 */

"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

export function AutoRefresh({ intervalMs }: { intervalMs: number }) {
  const router = useRouter();

  useEffect(() => {
    const timer = setInterval(() => router.refresh(), intervalMs);
    return () => clearInterval(timer);
  }, [router, intervalMs]);

  return null;
}
