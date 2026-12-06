// Proxy de reserva en Vercel para «Radar de aviones»: mismo código que el Cloudflare Worker (worker.js).
// Los días de fútbol las operadoras españolas bloquean las IP de *.workers.dev (orden de LaLiga); Vercel usa otras IP.
// Variables de entorno (vercel env add): ADSBLOL_KEY y, opcionales, OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET.
import worker from "./worker.js";
export const config = { matcher: "/(.*)" };
export default function middleware(request) {
  return worker.fetch(request, {
    ADSBLOL_KEY: process.env.ADSBLOL_KEY,
    OPENSKY_CLIENT_ID: process.env.OPENSKY_CLIENT_ID,
    OPENSKY_CLIENT_SECRET: process.env.OPENSKY_CLIENT_SECRET,
  });
}
