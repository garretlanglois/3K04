/**
 * Author: Garret Langlois
 * Last modified: 2026-11-02
 * Purpose: The account forms on the Administration page (HMS-FR-008): one
 * to create an account, and one per account to change its role, set a new
 * password, or disable it.
 */

"use client";

import { useActionState } from "react";
import { createAccountAction, updateAccountAction } from "@/app/admin/actions";
import { DataTable, inputClass, Select } from "@/components/QueryParts";
import { Button } from "@/components/ui/button";
import { ROLES } from "@/conf/roles";
import type { Account } from "@/lib/accounts/accounts";

export function AccountManager({ accounts }: { accounts: Account[] }) {
  const [message, create, pending] = useActionState(createAccountAction, "");
  return (
    <div className="flex flex-col gap-6">
      <form
        action={create}
        aria-label="Create an account"
        className="flex flex-wrap gap-3"
      >
        <input
          name="username"
          required
          placeholder="Username"
          aria-label="Username"
          className={inputClass}
        />
        <input
          name="password"
          type="password"
          required
          placeholder="Password"
          aria-label="Password"
          className={inputClass}
        />
        <RoleSelect label="Role" />
        <Button type="submit" disabled={pending}>
          Create account
        </Button>
        <p role="status">{message}</p>
      </form>
      <DataTable
        caption="User accounts"
        columns={["Username", "Role, password and status"]}
        rows={accounts.map((a) => ({
          key: a.user_id,
          cells: [a.username, <AccountForm key="form" account={a} />],
        }))}
      />
    </div>
  );
}

function AccountForm({ account }: { account: Account }) {
  const [message, update, pending] = useActionState(updateAccountAction, "");
  return (
    <form action={update} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="userId" value={account.user_id} />
      <RoleSelect label={`Role of ${account.username}`} role={account.role} />
      <input
        name="password"
        type="password"
        placeholder="New password (optional)"
        aria-label={`New password for ${account.username}`}
        className={inputClass}
      />
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          name="active"
          defaultChecked={account.is_active === 1}
        />
        Active
      </label>
      <Button type="submit" size="sm" disabled={pending}>
        Save
      </Button>
      <span role="status">{message}</span>
    </form>
  );
}

function RoleSelect({
  label,
  role = "NURSE",
}: {
  label: string;
  role?: string;
}) {
  return (
    <Select name="role" defaultValue={role} aria-label={label}>
      {ROLES.map((r) => (
        <option key={r.code} value={r.code}>
          {r.name}
        </option>
      ))}
    </Select>
  );
}
