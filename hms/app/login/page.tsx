/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Sign-in page. Anyone not signed in is sent here.
 */

import { redirect } from "next/navigation";
import { Suspense } from "react";
import { LoginForm } from "@/components/LoginForm";
import { getCurrentUser, LOCKED_MESSAGE } from "@/lib/session";

export default function LoginPage({ searchParams }: PageProps<"/login">) {
  return (
    <main
      aria-label="Sign in"
      className="flex flex-1 flex-col items-center p-10"
    >
      <h1 className="mb-6 text-2xl font-semibold">Sign in to the HMS</h1>
      <Suspense fallback={<p>Loading…</p>}>
        <LoginContent searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function LoginContent({
  searchParams,
}: {
  searchParams: PageProps<"/login">["searchParams"];
}) {
  const params = await searchParams;
  const next = typeof params.next === "string" ? params.next : "/";

  // Already signed in: skip the form.
  if (await getCurrentUser().catch(() => null)) redirect("/");

  return (
    <LoginForm
      next={next}
      notice={params.locked === "1" ? LOCKED_MESSAGE : null}
    />
  );
}
