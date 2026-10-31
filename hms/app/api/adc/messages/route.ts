/**
 * Author: Garret Langlois
 * Last modified: 2026-10-31
 * Purpose: Placeholder endpoint that receives messages from ADCs and logs
 * them. It does not validate or store them yet.
 */

// POST /api/adc/messages with a JSON body.
export async function POST(request: Request) {
  let message: unknown;
  try {
    message = await request.json();
  } catch {
    return Response.json(
      { error: "Request body must be valid JSON." },
      { status: 400 },
    );
  }

  console.log("[ADC message]", JSON.stringify(message, null, 2));

  // 202: received, but not processed yet.
  return Response.json({ status: "received" }, { status: 202 });
}
