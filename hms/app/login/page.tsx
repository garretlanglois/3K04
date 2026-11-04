/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Sign-in page. Anyone not signed in is sent here.
 */

import { redirect } from "next/navigation";
import { Suspense } from "react";
import { LoginForm } from "@/components/LoginForm";
import { getDemoAccounts } from "@/lib/accounts/demoAccounts";
import { getCurrentUser, LOCKED_MESSAGE } from "@/lib/accounts/session";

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
    <div className="flex flex-col items-center gap-10">
      <LoginForm
        next={next}
        notice={params.locked === "1" ? LOCKED_MESSAGE : null}
      />
      <DemoAccounts />
    </div>
  );
}

// Test accounts for demonstrating the project; hidden when demos are off.
function DemoAccounts() {
  const accounts = getDemoAccounts();
  if (accounts.length === 0) return null;

  return (
    <section
      aria-labelledby="demo-accounts-heading"
      className="border-2 border-black bg-amber-100 p-4 text-black shadow-lg"
    >
      <h2 id="demo-accounts-heading" className="font-semibold">
        Demo accounts<
      </h2>
      <p className="mb-3 text-xs">
        Test profiles for each HMS user type, for demonstration only.
      </p>
      <table className="text-left text-sm">
        <thead>
          <tr>
            <th scope="col" className="pr-6 pb-1">
              User type
            </th>
            <th scope="col" className="pr-6 pb-1">
              Username
            </th>
            <th scope="col" className="pb-1">
              Password
            </th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {accounts.map((account) => (
            <tr key={account.username}>
              <td className="pr-6 font-sans">{account.label}</td>
              <td className="pr-6 select-all">{account.username}</td>
              <td className="select-all">{account.password}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
