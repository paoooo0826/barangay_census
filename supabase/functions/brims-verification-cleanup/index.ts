import { timingSafeEqual } from "node:crypto";
import { createClient } from "npm:@supabase/supabase-js@2.110.6";

const validBuckets = new Set(["resident-verification", "household-images"]);

Deno.serve(async (request: Request) => {
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });

  const expected = Deno.env.get("BRIMS_CLEANUP_TOKEN");
  const received = request.headers.get("x-brims-cleanup-token") ?? "";
  const encode = (value: string) => new TextEncoder().encode(value);
  const supplied = encode(received);
  const expectedBytes = encode(expected ?? "");
  if (!expected || supplied.length !== expectedBytes.length ||
      !timingSafeEqual(supplied, expectedBytes))
    return new Response(null, { status: 401 });

  const url = Deno.env.get("SUPABASE_URL");
  let key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    if (typeof keys?.default === "string" && keys.default) key = keys.default;
  } catch { /* Fall back to the legacy server-side service role key. */ }
  if (!url || !key)
    return Response.json({ error: "Cleanup is not configured" }, { status: 503 });

  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await supabase.rpc("claim_expired_census_uploads");
  if (error || !Array.isArray(data))
    return Response.json({ error: "Unable to claim cleanup batch" }, { status: 502 });

  let requested = 0;
  let failed = 0;
  for (const bucket of validBuckets) {
    const paths = data.filter((item) => item?.bucket === bucket &&
      typeof item.path === "string").map((item) => item.path);
    if (!paths.length) continue;
    requested += paths.length;
    const result = await supabase.storage.from(bucket).remove(paths);
    if (result.error) failed += paths.length;
  }
  // Paths can contain account IDs. Keep them out of logs and HTTP responses.
  return Response.json({ requested, failed }, { status: failed ? 502 : 200 });
});
