/**
 * Author: Garret Langlois
 * Last modified: 2026-11-03
 * Purpose: Beeps every 2 seconds while an unacknowledged critical alarm is
 * active (HMS-NFR-008). Browsers only allow sound after the user has
 * clicked or typed on the page, so it starts then if it was blocked.
 */

"use client";

import { useEffect } from "react";

export function AlarmTone({ active }: { active: boolean }) {
  useEffect(() => {
    if (!active) return;
    const audio = new AudioContext();
    const beep = () => {
      if (audio.state !== "running") return void audio.resume();
      const tone = audio.createOscillator();
      tone.frequency.value = 880;
      tone.connect(audio.destination);
      tone.start();
      tone.stop(audio.currentTime + 0.4);
    };
    const unlock = () => void audio.resume();
    window.addEventListener("pointerdown", unlock);
    window.addEventListener("keydown", unlock);
    beep();
    const timer = setInterval(beep, 2000);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
      void audio.close();
    };
  }, [active]);
  return null;
}
