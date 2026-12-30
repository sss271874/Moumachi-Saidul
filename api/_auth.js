const DEFAULT_SUPABASE_URL = "https://nmxkmhtlkvzrwqhtklbk.supabase.co";
const DEFAULT_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_7pX54oBvRO_hz4UeT-09kA_Ah3wU1nz";
const AUTH_TIMEOUT_MS = 6000;

function getBearerToken(req) {
  const header = req.headers?.authorization || req.headers?.Authorization || "";
  if (typeof header !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : "";
}

export async function verifySupabaseAuth(req) {
  if (String(process.env.DISABLE_API_AUTH || "").trim().toLowerCase() === "true") {
    return { ok: true, user: null, skipped: true };
  }

  const token = getBearerToken(req);
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: "Authentication required. Please sign in to your Cloud Account first."
    };
  }

  const supabaseUrl = String(process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/+$/, "");
  const supabaseKey = String(
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    DEFAULT_SUPABASE_PUBLISHABLE_KEY
  ).trim();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);

  try {
    const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: "GET",
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${token}`
      },
      signal: controller.signal
    });

    if (!response.ok) {
      return {
        ok: false,
        status: 401,
        error: "Session expired or invalid. Please sign in again."
      };
    }

    const user = await response.json();
    if (!user?.id) {
      return {
        ok: false,
        status: 401,
        error: "Invalid authentication session. Please sign in again."
      };
    }

    return { ok: true, user };
  } catch (err) {
    const isTimeout = err?.name === "AbortError";
    return {
      ok: false,
      status: isTimeout ? 504 : 502,
      error: isTimeout
        ? "Authentication check timed out. Please try again."
        : "Could not verify authentication session."
    };
  } finally {
    clearTimeout(timer);
  }
}
