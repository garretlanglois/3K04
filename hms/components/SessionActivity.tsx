/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Keeps a signed-in session open while the user is active, and
 * locks the screen T_HMS_SESSION after the last input (HMS-NFR-004).
 *
 * Input is keys, clicks, scrolling and touches; mouse movement alone and
 * the dashboard's automatic refresh don't count. The server is told about
 * input at most every REPORT_EVERY_MS, along with how long ago it happened,
 * so a late report doesn't extend the session.
 */

"use client";

import { useEffect } from "react";
import { T_HMS_SESSION_SECONDS } from "@/conf/constants";

const REPORT_EVERY_MS = 10_000;
const INPUT_EVENTS = ["keydown", "pointerdown", "wheel", "touchstart"];

export function SessionActivity() {
  useEffect(() => {
    let lastInput = Date.now();
    let lastReport = 0;
    let reportTimer: ReturnType<typeof setTimeout> | undefined;

    // A full page load, not router.push(): it also drops the pages the
    // client router has cached, so no HMS data stays in memory.
    function leave(path: string) {
      window.location.assign(path);
    }

    function lock() {
      leave("/login?locked=1");
    }

    function report() {
      reportTimer = undefined;
      lastReport = Date.now();
      fetch("/api/session/activity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idleMs: Date.now() - lastInput }),
      })
        .then((response) => {
          // The session ended on the server. It may have just been signed
          // out (the Sign out click is input too), so don't say "locked".
          if (response.status === 401) leave("/login");
        })
        .catch(() => {
          // The server is unreachable; the next input tries again.
        });
    }

    function onInput() {
      lastInput = Date.now();
      if (reportTimer) return;
      const wait = Math.max(0, lastReport + REPORT_EVERY_MS - Date.now());
      reportTimer = setTimeout(report, wait);
    }

    for (const type of INPUT_EVENTS) {
      window.addEventListener(type, onInput, { passive: true, capture: true });
    }
    const lockCheck = setInterval(() => {
      if (Date.now() - lastInput >= T_HMS_SESSION_SECONDS * 1000) lock();
    }, 1000);

    return () => {
      for (const type of INPUT_EVENTS) {
        window.removeEventListener(type, onInput, { capture: true });
      }
      clearInterval(lockCheck);
      clearTimeout(reportTimer);
    };
  }, []);

  return null;
}
