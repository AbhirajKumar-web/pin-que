import { runPostPin } from "./post-pin.mjs";

export const config = { background: true };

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

  return runPostPin({ background: true });
};
