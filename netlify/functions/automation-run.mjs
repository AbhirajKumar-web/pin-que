export default async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const password = process.env.ADMIN_PASSWORD;
  if (!password) return new Response("ADMIN_PASSWORD is not set", { status: 500 });

  let body;
  try {
    body = await req.json();
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }
  if (!body || body.token !== password) {
    return new Response("Unauthorized", { status: 401 });
  }

  let response;
  try {
    response = await fetch(new URL("/.netlify/functions/automation-run-background", req.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: password }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    console.error("[automation-run] Could not start background worker:", error.message || error);
    return new Response("Could not start background automation", { status: 502 });
  }

  if (response.status === 202) return new Response(null, { status: 202 });
  const detail = await response.text().catch(() => "");
  return new Response(detail || "Background automation returned an unexpected response", {
    status: response.status >= 400 ? response.status : 502,
  });
};
