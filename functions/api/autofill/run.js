/**
 * Cloudflare Pages Function fallback.
 *
 * Profile-backed autofill is handled by the Worker control plane (worker.js),
 * which loads the authenticated user's encrypted profile from D1. This Pages
 * endpoint is disabled so it cannot accept a client-supplied profile or read a
 * static profile snapshot.
 */
export async function onRequestPost() {
  return new Response(
    JSON.stringify({
      success: false,
      error: "Autofill runs on the Worker control plane or your paired PC.",
      code: "autofill_disabled_on_pages",
    }),
    {
      status: 503,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    }
  );
}
