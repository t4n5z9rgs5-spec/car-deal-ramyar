import webpush from "web-push";
import { kvGet, kvSet, type Db } from "./db.js";

type Keys = { publicKey: string; privateKey: string };

/** Nycklarna sparas i databasen så push överlever omstart på en tom disk. */
export async function loadVapid(db: Db, subject: string): Promise<Keys> {
  const existing = await kvGet(db, "vapid");
  const keys: Keys = existing ? (JSON.parse(existing) as Keys) : webpush.generateVAPIDKeys();
  if (!existing) await kvSet(db, "vapid", JSON.stringify(keys));
  const vapidSubject = subject.startsWith("https://") ? subject : "mailto:owner@car-deal.local";
  webpush.setVapidDetails(vapidSubject, keys.publicKey, keys.privateKey);
  return keys;
}

export async function sendPush(db: Db, payload: { title: string; body: string; url?: string }) {
  const subs = await db.all<{ endpoint: string; p256dh: string; auth: string }>(
    "SELECT endpoint, p256dh, auth FROM push_subs",
  );
  const body = JSON.stringify(payload);
  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        body,
        { timeout: 15_000 },
      );
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        await db.run("DELETE FROM push_subs WHERE endpoint = ?", sub.endpoint);
      }
    }
  }
}
