// Next.js calls register() once when the server starts, and waits for it
// to finish before handling requests.
export async function register() {
  // sqlite3 is a native Node module and cannot load in the Edge runtime.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { initDb } = await import("./lib/db");

  // A failure here stops the server from starting.
  const db = await initDb();
  await db.close();
}
