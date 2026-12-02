import { handleAdsEvent } from "../ads-routes.js";
import { handleAudiencePersistence } from "../audience-persistence-transport.js";

export default async function handler(req, res) {
  const action = req.query?.action || new URL(req.url || "/", "https://app.yincorp.com.br").searchParams.get("action");
  if (action === "event") return handleAdsEvent(req, res);
  if (action === "audience-persistence") return handleAudiencePersistence(req, res);
  res.setHeader("Cache-Control", "no-store");
  return res.status(410).json({ success: false, error: "service_retired" });
}
