const json = (body) =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

export default async (req) => {
  if (req.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  return json({
    dry_run: String(process.env.DRY_RUN || "true").toLowerCase() !== "false",
    require_approval: String(process.env.REQUIRE_APPROVAL || "false").toLowerCase() === "true",
    schedule: "30 3,8,15 * * *",
    timezone: "UTC",
  });
};
