import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import webpush from "web-push";
import type { Db } from "./db.js";

type Keys = { publicKey: string; privateKey: string };

export function loadVapid(dir: string, subject: string): Keys {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "vapid.json");
  let keys: Keys;
  if (existsSync(file)) keys = JSON.parse(readFileSync(file, "utf8")) as Keys;
  else {
    keys = webpush.generateVAPIDKeys();
    writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
  }
  const vapidSubject = subject.startsWith("https://") ? subject : "mailto:owner@car-deal.local";
  webpush.setVapidDetails(vapidSubject, keys.publicKey, keys.privateKey);
  return keys;
}

export async function sendPush(db: Db, payload: { title: string; body: string; url?: string }) {
  const subs = db.prepare("SELECT endpoint, p256dh, auth FROM push_subs").all() as Array<{
    endpoint: string;
    p256dh: string;
    auth: string;
  }>;
  const body = JSON.stringify(payload);
  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        body,
      );
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        db.prepare("DELETE FROM push_subs WHERE endpoint = ?").run(sub.endpoint);
      }
    }
  }
}
