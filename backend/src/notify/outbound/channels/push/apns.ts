import { createPrivateKey, sign } from "node:crypto";
import { connect } from "node:http2";
import type { Push } from "draft-core/push";

export interface ApnsConfig { key: string; keyId: string; teamId: string }
export interface ApnsDevice { token: string; app_id: string; apns_environment: "sandbox" | "production" }
/** gone: Apple no longer accepts this token, so the device is deleted. */
export type ApnsResult = { status: "sent" } | { status: "gone" } | { status: "failed"; reason: string };

export function apnsConfig(env: Record<string, string | undefined> = process.env): ApnsConfig | null {
  const { APNS_KEY: key, APNS_KEY_ID: keyId, APNS_TEAM_ID: teamId } = env;
  // A host that keeps a value on one line writes the .p8 newlines as "\n".
  return key && keyId && teamId ? { key: key.replaceAll("\\n", "\n"), keyId, teamId } : null;
}

// Apple refuses a token older than an hour, and refuses new ones made more often than every 20 minutes.
let cached: { keyId: string; token: string; madeAt: number } | null = null;

export function providerToken(config: ApnsConfig, now = Date.now()): string {
  if (cached && cached.keyId === config.keyId && now - cached.madeAt < 50 * 60_000) return cached.token;
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = `${part({ alg: "ES256", kid: config.keyId })}.${part({ iss: config.teamId, iat: Math.floor(now / 1000) })}`;
  const signature = sign("sha256", Buffer.from(signed), { key: createPrivateKey(config.key), dsaEncoding: "ieee-p1363" }).toString("base64url");
  cached = { keyId: config.keyId, token: `${signed}.${signature}`, madeAt: now };
  return cached.token;
}

export const apnsPayload = (push: Push, badge: number) => ({
  aps: { alert: { title: push.title, body: push.body }, badge, sound: "default", "thread-id": push.target.roomId },
  target: push.target,
});

export function sendApns(config: ApnsConfig, device: ApnsDevice, payload: object): Promise<ApnsResult> {
  const host = device.apns_environment === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
  return new Promise((resolve) => {
    const session = connect(`https://${host}`);
    const done = (result: ApnsResult) => { session.close(); resolve(result); };
    session.on("error", (error) => done({ status: "failed", reason: error.message }));
    const request = session.request({
      ":method": "POST", ":path": `/3/device/${device.token}`, authorization: `bearer ${providerToken(config)}`,
      "apns-topic": device.app_id, "apns-push-type": "alert", "apns-priority": "10",
    });
    let status = 0;
    let body = "";
    request.setEncoding("utf8");
    request.setTimeout(10_000, () => done({ status: "failed", reason: "timeout" }));
    request.on("response", (headers) => { status = Number(headers[":status"]); });
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("error", (error) => done({ status: "failed", reason: error.message }));
    request.on("end", () => {
      if (status === 200) return done({ status: "sent" });
      const reason = (() => { try { return String(JSON.parse(body).reason); } catch { return `status_${status}`; } })();
      done(status === 410 || reason === "BadDeviceToken" ? { status: "gone" } : { status: "failed", reason });
    });
    request.end(JSON.stringify(payload));
  });
}
