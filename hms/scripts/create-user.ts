/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Creates an HMS user account from the command line, until the
 * HMS has a user management page (HMS-FR-008). The password is typed at a
 * hidden prompt, or piped in for scripts, and stored only as a hash.
 *
 * Usage (from the hms folder):
 *   npm run create-user -- --username jsmith --role IT_ADMIN
 *   npm run create-user -- --username jsmith --role NURSE --badge B-1042
 *   echo "a long password" | npm run create-user -- --username ... --role ...
 * Uses the same database as the app (DB_FILE, default hms.db).
 */

import { parseArgs } from "node:util";
import { AccountError, createUser } from "../lib/accounts/auth";
import { closeDb } from "../lib/db";
import { MIN_PASSWORD_LENGTH } from "../lib/accounts/password";

const { values } = parseArgs({
  options: {
    username: { type: "string" },
    role: { type: "string" },
    badge: { type: "string" },
  },
});

async function main(): Promise<number> {
  if (!values.username || !values.role) {
    console.error(
      "Usage: npm run create-user -- --username <name> --role <ROLE> [--badge <id>]",
    );
    return 1;
  }

  let password: string;
  if (process.stdin.isTTY) {
    console.log(`Passwords need at least ${MIN_PASSWORD_LENGTH} characters.`);
    password = await promptHidden("Password: ");
    if ((await promptHidden("Repeat password: ")) !== password) {
      console.error("The passwords don't match. No account was created.");
      return 1;
    }
  } else {
    password = (await readStdin()).split(/\r?\n/)[0];
  }

  try {
    const userId = await createUser({
      username: values.username,
      password,
      role: values.role,
      badgeId: values.badge,
    });
    console.log(
      `Created ${values.username} (${values.role.toUpperCase()}), user ID ${userId}.`,
    );
    return 0;
  } catch (err) {
    if (err instanceof AccountError) {
      console.error(`${err.message} No account was created.`);
      return 1;
    }
    throw err;
  } finally {
    await closeDb();
  }
}

// Reads a line without showing what's typed.
function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  process.stdout.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();

  return new Promise((resolve) => {
    let value = "";
    const finish = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          finish();
          resolve(value);
          return;
        }
        if (char === "\u0003") {
          // Ctrl+C
          finish();
          process.exit(130);
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
        } else {
          value += char;
        }
      }
    };
    stdin.on("data", onData);
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
