/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Reloads the current page's server data on an interval, so the
 * dashboard shows changes without a manual reload. If the HMS server stops
 * answering, it shows a banner and keeps retrying, and reloads once the
 * server is back.
 */

"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

export function AutoRefresh({ intervalMs }: { intervalMs: number }) {
  const router = useRouter();
  const [lost, setLost] = useState(false);

  useEffect(() => {
    const timer = setInterval(async () => {
      // A light request first: if the server doesn't answer, say so.
      const ok = await fetch("/login", { method: "HEAD", cache: "no-store" })
        .then((response) => response.ok)
        .catch(() => false);
      setLost(!ok);
      if (ok) router.refresh();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [router, intervalMs]);

  return lost ? (
    <p
      role="alert"
      className="m-5 border-2 border-black bg-red-100 p-3 font-semibold text-black"
    >
      Connection to the HMS lost. The information below may be out of date.
      Retrying…
    </p>
  ) : null;
}
