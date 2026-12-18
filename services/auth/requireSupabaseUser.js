/**
 * Verifies Supabase access tokens and attaches the authoritative user to requests.
 */

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Verifies the bearer token against Supabase Auth and reads trusted app metadata.
 *
 * @param {import("express").Request} req - Express request.
 * @param {import("express").Response} res - Express response.
 * @param {import("express").NextFunction} next - Express next handler.
 * @returns {Promise<void>} Resolves after authentication succeeds or responds to the request.
 */
async function requireSupabaseUser(req, res, next) {
  const authorization = req.get("authorization") ?? "";
  const tokenMatch = authorization.match(/^Bearer\s+(\S+)$/i);
  if (!tokenMatch) {
    res.status(401).json({ error: "A valid bearer token is required." });
    return;
  }

  const { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
    console.error("Supabase authentication configuration is missing.");
    res.status(503).json({ error: "Authentication is not configured." });
    return;
  }

  let response;
  try {
    response = await fetch(`${SUPABASE_URL.replace(/\/+$/, "")}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        Authorization: `Bearer ${tokenMatch[1]}`,
      },
    });
  } catch (error) {
    console.error("Unable to reach Supabase Auth:", error);
    res.status(503).json({ error: "Authentication service is unavailable." });
    return;
  }

  if (response.status === 401 || response.status === 403) {
    res.status(401).json({ error: "The bearer token is invalid or expired." });
    return;
  }
  if (!response.ok) {
    console.error(
      "Supabase Auth returned an unexpected status:",
      response.status,
    );
    res.status(503).json({ error: "Authentication service is unavailable." });
    return;
  }

  let user;
  try {
    user = await response.json();
  } catch (error) {
    console.error("Supabase Auth returned an invalid user response:", error);
    res.status(503).json({ error: "Authentication service is unavailable." });
    return;
  }
  if (!isRecord(user) || typeof user.id !== "string" || !user.id.trim()) {
    console.error("Supabase Auth returned a user without a valid ID.");
    res.status(503).json({ error: "Authentication service is unavailable." });
    return;
  }

  const appMetadata = isRecord(user.app_metadata) ? user.app_metadata : {};
  req.authenticatedUser = {
    id: user.id,
    email: typeof user.email === "string" ? user.email : null,
    isAdmin: appMetadata.wbp_admin === true,
  };
  next();
}

module.exports = { requireSupabaseUser };
