/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: Administration page: user account management for IT Admins
 * (HMS-FR-008). Other roles see the access-denied message.
 */

import { connection } from "next/server";
import { Suspense } from "react";
import { AccountManager } from "@/components/AccountManager";
import { listAccounts } from "@/lib/accounts/accounts";
import { checkAccess } from "@/lib/accounts/checkAccess";

export default function AdministrationPage() {
  return (
    <main aria-label="Administration" className="flex-1 p-5">
      <h1 className="mb-4 text-2xl font-semibold">User accounts</h1>
      <Suspense fallback={<p>Loading accounts…</p>}>
        <Accounts />
      </Suspense>
    </main>
  );
}

async function Accounts() {
  // Read the database on each request, not once at build time.
  await connection();
  const denied = await checkAccess("MANAGE_ACCOUNTS", "USERS");
  return denied ?? <AccountManager accounts={await listAccounts()} />;
}
