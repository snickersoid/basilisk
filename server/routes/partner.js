import express from "express";
import crypto from "crypto";
import db from "../db.js";
import { PARTNER_BOTS } from "../events.js";

// TASK-OWNER 26.11.2026 (слово владельца): партнёрский бот (сейчас @CleanPandaBot) узнаёт, кто разместил
// задание partner_bot, чтобы закрепить пришедших по /start bsk_<taskId> рефералами за рекламодателем.
// GET /api/partner/task-owner?bot=cleanpandabot&task=<id>&ts=<unix>&sig=<hex>
//   sig = HMAC-SHA256(ключ партнёра из env PARTNER_BOTS[bot].keyEnv, `task-owner|<task>|<ts>`), окно ±300 с.
// Ответ: {tg_id} только для заданий type=partner_bot ЭТОГО бота; иначе 404. Больше никаких данных.
export const partnerRouter = express.Router();

const RL = new Map();
function limited(k, max) {
  const t = Date.now(), w = RL.get(k);
  if (!w || t - w.s > 60000) { RL.set(k, { s: t, n: 1 }); return false; }
  w.n += 1; return w.n > max;
}
setInterval(() => { const t = Date.now(); for (const [k, w] of RL) if (t - w.s > 60000) RL.delete(k); }, 60000).unref();

partnerRouter.get("/task-owner", (req, res) => {
  const ip = String(req.headers["x-real-ip"] || req.socket.remoteAddress || "");
  if (limited("ip:" + ip, 240)) return res.status(429).json({ error: "rate_limited" });
  const bot = String(req.query.bot || "cleanpandabot").toLowerCase();
  const task = String(req.query.task || ""), ts = String(req.query.ts || ""), sig = String(req.query.sig || "");
  const pb = PARTNER_BOTS[bot];
  if (!pb) return res.status(404).json({ error: "unknown_bot" });
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(task) || !/^\d{1,12}$/.test(ts) || !/^[0-9a-f]{64}$/i.test(sig)) return res.status(400).json({ error: "bad_params" });
  const key = process.env[pb.keyEnv] || "";
  if (!key) return res.status(503).json({ error: "not_configured" });
  const calc = crypto.createHmac("sha256", key).update(`task-owner|${task}|${ts}`).digest();
  const got = Buffer.from(sig, "hex");
  if (got.length !== calc.length || !crypto.timingSafeEqual(got, calc)) return res.status(403).json({ error: "bad_sig" });
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 300) return res.status(403).json({ error: "stale" });
  const t = db.data.partnerTasks && db.data.partnerTasks[task];
  if (!t || t.type !== "partner_bot" || String(t.partnerBot || "").toLowerCase() !== bot) return res.status(404).json({ error: "not_found" });
  const owner = String(t.createdBy || "");
  if (!/^\d{3,15}$/.test(owner)) return res.status(404).json({ error: "no_owner" });
  res.json({ tg_id: Number(owner), task, bot });
});
