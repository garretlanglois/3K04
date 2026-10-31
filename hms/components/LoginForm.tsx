/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: The sign-in form. Shows the error from a failed attempt and
 * keeps the username so only the password needs retyping.
 */

"use client";

import { useActionState } from "react";
import { signIn, type SignInState } from "@/app/login/actions";
import { RoleHelp } from "@/components/RoleHelp";
import { Button } from "@/components/ui/button";

const inputClass = "h-10 w-full border-2 border-black bg-white px-2 text-black";

export function LoginForm({
  next,
  notice,
}: {
  // Where to go after signing in.
  next: string;
  // Shown above the form, such as after a session locks.
  notice: string | null;
}) {
  const [state, formAction, pending] = useActionState<SignInState, FormData>(
    signIn,
    { error: null, username: "" },
  );

  return (
    <form
      action={formAction}
      aria-label="Sign in"
      className="relative flex w-96 flex-col gap-4 border-2 border-black p-6 pt-12 shadow-lg"
    >
      <div className="absolute top-2 right-2">
        <RoleHelp />
      </div>
      {notice && !state.error && (
        <p
          role="status"
          className="border-2 border-black bg-amber-100 p-3 text-sm text-black"
        >
          {notice}
        </p>
      )}
      {state.error && (
        <p
          role="alert"
          className="border-2 border-black bg-red-100 p-3 text-sm font-semibold text-black"
        >
          {state.error}
        </p>
      )}
      <input type="hidden" name="next" value={next} />
      <div className="flex flex-col gap-1">
        <label htmlFor="login-username" className="text-xs font-semibold">
          Username
        </label>
        <input
          id="login-username"
          name="username"
          autoComplete="username"
          required
          autoFocus
          defaultValue={state.username}
          className={inputClass}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="login-password" className="text-xs font-semibold">
          Password
        </label>
        <input
          id="login-password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          className={inputClass}
        />
      </div>
      <Button type="submit" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}
