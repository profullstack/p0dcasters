/**
 * ICE servers for the room's WebRTC mesh: public STUN plus our TURN relay
 * (STUDIO_TURN_URLS, comma separated, with STUDIO_TURN_USERNAME and
 * STUDIO_TURN_CREDENTIAL) for guests behind a NAT that blocks direct paths.
 */
function env(key: string): string | undefined {
  return process.env[key];
}

export function iceServers(): RTCIceServerLike[] {
  const out: RTCIceServerLike[] = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];
  const urls = (env("STUDIO_TURN_URLS") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (urls.length && env("STUDIO_TURN_USERNAME") && env("STUDIO_TURN_CREDENTIAL")) {
    out.push({ urls, username: env("STUDIO_TURN_USERNAME"), credential: env("STUDIO_TURN_CREDENTIAL") });
  }
  return out;
}

export type RTCIceServerLike = { urls: string[]; username?: string; credential?: string };
