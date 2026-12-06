// Proxy de datos ADS-B para la app «Radar de aviones» (cuenca87.github.io/radar-aviones).
// Las API de origen no admiten CORS: este Worker las consulta, normaliza el formato y añade CORS.
//   GET /area?lat=..&lon=..&r=..   aviones en un círculo (r en millas náuticas, máx. 250)
//        1º adsb.lol (secreto ADSBLOL_KEY = clave; sin ella, cupo por IP compartida); si falla -> OpenSky
//   GET /track?icao24=..           recorrido del vuelo actual (adsb.lol; respaldo OpenSky)
//   GET /foto?hex=..               foto del avión (planespotters.net)
//   GET /buscar?q=..               buscar un avión por indicativo, nº de vuelo, matrícula o código ICAO
// OpenSky con cuenta: secretos OPENSKY_CLIENT_ID y OPENSKY_CLIENT_SECRET (wrangler secret put ...).
// Sin ellos usa OpenSky anónimo (cupo menor).
// Caché en memoria por isolate (la Cache API no funciona en *.workers.dev): misma zona redondeada = 1 petición cada 8 s.

const ORIGENES = [/^https:\/\/cuenca87\.github\.io$/, /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/];
const UA = "radar-aviones/1.0 (+https://cuenca87.github.io/radar-aviones/)";
const memo = new Map();
let errAdsb = "", openskyCaidoHasta = 0, token = null, tokenHasta = 0, adsbAgotadoHasta = 0, cupoAdsb = null;

function cors(req) {
  const o = req.headers.get("Origin") || "";
  return ORIGENES.some(r => r.test(o)) ? { "Access-Control-Allow-Origin": o, "Vary": "Origin", "Access-Control-Expose-Headers": "X-Fuente, X-Cupo" } : {};
}
const json = (req, obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors(req), ...extra } });

async function memoizar(clave, ttl, fn) {
  const m = memo.get(clave);
  if (m && Date.now() - m.t < ttl) return m.v;
  const v = await fn();
  memo.set(clave, { t: Date.now(), v });
  if (memo.size > 400) for (const [k, x] of memo) if (Date.now() - x.t > 60000) memo.delete(k);
  return v;
}

// ---- adsb.lol ----
// Con clave (secreto ADSBLOL_KEY, cabecera x-api-key) el cupo es de la clave; sin ella, de la IP de salida
// de Cloudflare (compartida con otros: 429 frecuentes) -> se reintenta hasta 3 veces.
async function areaAdsbLol(env, lat, lon, r) {
  const cab = { "User-Agent": UA, ...(env.ADSBLOL_KEY ? { "x-api-key": env.ADSBLOL_KEY } : {}) };
  let res;
  for (let i = 0; i < (env.ADSBLOL_KEY ? 1 : 3); i++) {
    res = await fetch(`https://api.adsb.lol/v2/point/${lat}/${lon}/${r}`, { headers: cab, signal: AbortSignal.timeout(8000) });
    if (res.status !== 429) break;
  }
  const rem = res.headers.get("x-ratelimit-remaining");
  if (rem != null) cupoAdsb = +String(rem).split(",")[0];
  if (res.status === 429) {
    if (env.ADSBLOL_KEY) adsbAgotadoHasta = Date.now() + Math.min(3600, +(res.headers.get("x-ratelimit-reset") || 600)) * 1000;
    throw new Error("adsb.lol: cupo agotado (429)");
  }
  if (!res.ok) throw new Error("adsb.lol " + res.status + " " + (await res.text()).slice(0, 120));
  const j = await res.json();
  return normalizarReadsb("adsb.lol", j.ac || [], j.now || Date.now());
}
function normalizarReadsb(fuente, lista, ahora) {
  return {
    fuente, ahora,
    ac: lista.filter(a => a.lat != null && a.lon != null).map(a => ({
      h: a.hex, f: (a.flight || "").trim(), r: a.r || "", t: a.t || "", d: a.desc || "", op: a.ownOp || "",
      lat: a.lat, lon: a.lon, alt: a.alt_baro === "ground" ? 0 : (a.alt_baro ?? a.alt_geom ?? null),
      suelo: a.alt_baro === "ground", gs: a.gs ?? null, trk: a.track ?? a.true_heading ?? null,
      vr: a.baro_rate ?? a.geom_rate ?? null, sq: a.squawk || "", cat: a.category || "",
      edad: a.seen_pos ?? a.seen ?? 0, emerg: a.emergency && a.emergency !== "none" ? a.emergency : "",
    })),
  };
}


// ---- adsb.fi (opendata, sin clave; 1 petición/s por IP) — mismo formato que adsb.lol ----
let fiCaidoHasta = 0; // adsb.fi responde 403 a las IP de Cloudflare: tras un 403, 1 h sin intentarlo
async function areaAdsbFi(lat, lon, r) {
  if (Date.now() < fiCaidoHasta) throw new Error("adsb.fi en pausa");
  let res;
  for (let i = 0; i < 2; i++) {
    res = await fetch(`https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${r}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8000) });
    if (res.status !== 429) break;
    await new Promise(z => setTimeout(z, 1100));
  }
  if (res.status === 403) fiCaidoHasta = Date.now() + 3600000;
  if (!res.ok) throw new Error("adsb.fi " + res.status);
  const j = await res.json();
  return normalizarReadsb("adsb.fi", j.aircraft || j.ac || [], (j.now || Date.now() / 1000) * 1000);
}

// ---- OpenSky ----
async function tokenOpenSky(env) {
  if (!env.OPENSKY_CLIENT_ID || !env.OPENSKY_CLIENT_SECRET) return null;
  if (token && Date.now() < tokenHasta) return token;
  const res = await fetch("https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: env.OPENSKY_CLIENT_ID, client_secret: env.OPENSKY_CLIENT_SECRET }),
  });
  if (!res.ok) return null;
  const j = await res.json();
  token = j.access_token; tokenHasta = Date.now() + (j.expires_in - 60) * 1000;
  return token;
}
// OpenSky rechaza las IP de Cloudflare (522 tras ~20 s): tiempo máximo corto y 10 min sin intentarlo tras un fallo.
async function openSky(env, ruta) {
  if (Date.now() < openskyCaidoHasta) throw new Error("OpenSky no disponible desde el proxy");
  let res;
  try {
    const t = await tokenOpenSky(env);
    res = await fetch("https://opensky-network.org/api" + ruta, { headers: { "User-Agent": UA, ...(t ? { Authorization: "Bearer " + t } : {}) }, signal: AbortSignal.timeout(7000) });
  } catch (e) { openskyCaidoHasta = Date.now() + 600000; throw new Error("OpenSky sin respuesta"); }
  if (res.status >= 500) openskyCaidoHasta = Date.now() + 600000;
  if (!res.ok) throw new Error("OpenSky " + res.status);
  return res.json();
}
async function areaOpenSky(env, lat, lon, r) {
  const dLat = r / 60, dLon = r / (60 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));
  const j = await openSky(env, `/states/all?lamin=${lat - dLat}&lomin=${lon - dLon}&lamax=${lat + dLat}&lomax=${lon + dLon}&extended=1`);
  const ahora = (j.time || Date.now() / 1000);
  const CAT = ["", "", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "B1", "B2", "B3", "B4", "", "B6", "B7", "C1", "C2", "C3"];
  return {
    fuente: "OpenSky" + (env.OPENSKY_CLIENT_ID ? "" : " (anónimo)"), ahora: ahora * 1000,
    ac: (j.states || []).filter(s => s[5] != null && s[6] != null).map(s => ({
      h: s[0], f: (s[1] || "").trim(), r: "", t: "", d: "", op: "", lat: s[6], lon: s[5],
      alt: s[8] ? 0 : (s[7] != null ? Math.round(s[7] / 0.3048) : (s[13] != null ? Math.round(s[13] / 0.3048) : null)),
      suelo: !!s[8], gs: s[9] != null ? s[9] * 1.943844 : null, trk: s[10],
      vr: s[11] != null ? Math.round(s[11] * 196.85) : null, sq: s[14] || "", cat: CAT[s[17]] || "",
      edad: Math.max(0, ahora - (s[3] || s[4] || ahora)), emerg: "", pais: s[2],
    })),
  };
}

// ---- recorrido del vuelo actual (adsb.lol /1/trace/full, formato readsb) ----
// Cada punto: [segundos desde timestamp, lat, lon, alt ft | "ground", gs, track, flags, vr, ...]; flags & 2 = empieza un tramo nuevo.
// Se devuelve solo el último tramo (el vuelo en curso), reducido a ~800 puntos: [lat, lon, alt, t_unix].
async function trazaAdsbLol(env, h) {
  // el recorrido completo se escribe cada pocos minutos: se le añaden los puntos más recientes (trace/recent)
  const cab = { "User-Agent": UA, ...(env.ADSBLOL_KEY ? { "x-api-key": env.ADSBLOL_KEY } : {}) };
  const [res, rec] = await Promise.all([
    fetch(`https://api.adsb.lol/1/trace/full/${h}`, { headers: cab, signal: AbortSignal.timeout(10000) }),
    fetch(`https://api.adsb.lol/1/trace/recent/${h}`, { headers: cab, signal: AbortSignal.timeout(10000) }).then(r => r.ok ? r.json() : { error: r.status }).catch(e => ({ error: String(e) })),
  ]);
  if (res.status === 404) throw new Error("sin recorrido guardado");
  if (!res.ok) throw new Error("adsb.lol traza " + res.status);
  const j = await res.json(), tr = j.trace || [];
  let añadidos = 0;
  if (rec && rec.trace && rec.trace.length) {
    const fin = j.timestamp + (tr.length ? tr[tr.length - 1][0] : 0);
    for (const p of rec.trace) { const t = rec.timestamp + p[0]; if (t > fin + 1) { tr.push([t - j.timestamp, ...p.slice(1)]); añadidos++; } }
  }
  let ini = 0;
  for (let i = tr.length - 1; i > 0; i--) if (tr[i][6] & 2) { ini = i; break; }
  // si el último tramo empieza en tierra y hay un despegue después, se corta en el último punto en tierra
  let tramo = tr.slice(ini);
  const ultTierra = tramo.map(p => p[3] === "ground").lastIndexOf(true);
  if (ultTierra > 0 && ultTierra < tramo.length - 1) tramo = tramo.slice(ultTierra);
  const paso = Math.max(1, Math.ceil(tramo.length / 800));
  const ruta = tramo.filter((p, i) => i % paso === 0 || i === tramo.length - 1)
    .map(p => [p[1], p[2], p[3] === "ground" ? 0 : p[3], Math.round(j.timestamp + p[0])]);
  return { fuente: "adsb.lol", recientes: añadidos, recErr: rec && rec.error || undefined, inicio: ruta.length ? ruta[0][3] : null, fin: ruta.length ? ruta[ruta.length - 1][3] : null, ruta };
}

// ---- búsqueda: indicativo (IBE3456), vuelo comercial (IB3456), matrícula (EC-MIH) o código ICAO (3451cf) ----
async function adsbLolLista(env, ruta) {
  const res = await fetch("https://api.adsb.lol" + ruta, { headers: { "User-Agent": UA, ...(env.ADSBLOL_KEY ? { "x-api-key": env.ADSBLOL_KEY } : {}) }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error("adsb.lol " + res.status);
  const j = await res.json();
  return normalizarReadsb("adsb.lol", j.ac || [], j.now || Date.now()).ac;
}
async function buscar(env, q) {
  const vistos = new Map(), añade = l => l.forEach(a => vistos.set(a.h, a));
  if (/^[0-9A-F]{6}$/.test(q)) añade(await adsbLolLista(env, "/v2/hex/" + q.toLowerCase()));
  if (!vistos.size && !q.includes("-")) añade(await adsbLolLista(env, "/v2/callsign/" + q));
  if (!vistos.size) añade(await adsbLolLista(env, "/v2/reg/" + q));
  let via = "";
  if (!vistos.size && /^[A-Z0-9]{2}\d{1,4}[A-Z]?$/.test(q)) { // número comercial (IATA) -> indicativo ICAO con adsbdb
    try {
      const r = await fetch("https://api.adsbdb.com/v0/callsign/" + q, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(6000) });
      const icao = r.ok ? (await r.json()).response?.flightroute?.callsign_icao : null;
      if (icao && icao !== q) { añade(await adsbLolLista(env, "/v2/callsign/" + icao)); via = icao; }
    } catch (e) { /* sin traducción */ }
  }
  return { q, via, ac: [...vistos.values()].filter(a => a.lat != null) };
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: { ...cors(req), "Access-Control-Allow-Methods": "GET", "Access-Control-Max-Age": "86400" } });
    const url = new URL(req.url);
    try {
      if (url.pathname === "/area") {
        let lat = +url.searchParams.get("lat"), lon = +url.searchParams.get("lon"), r = +url.searchParams.get("r") || 100;
        if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json(req, { error: "lat/lon" }, 400);
        lat = Math.round(lat * 4) / 4; lon = Math.round(lon * 4) / 4; r = Math.min(250, Math.ceil(r / 25) * 25);
        const d = await memoizar(`a${lat},${lon},${r}`, 8000, async () => {
          if (Date.now() > adsbAgotadoHasta) { try { return await areaAdsbLol(env, lat, lon, r); } catch (e) { errAdsb = String(e.message || e); } }
          try { return await areaAdsbFi(lat, lon, r); } catch (e) { errAdsb += " | " + String(e.message || e); }
          return areaOpenSky(env, lat, lon, Math.min(r, 150));
        });
        return json(req, { ...d, centro: [lat, lon], r }, 200, { "X-Fuente": d.fuente, "X-Cupo": cupoAdsb ?? "" });
      }
      if (url.pathname === "/track") {
        const h = (url.searchParams.get("icao24") || "").toLowerCase();
        if (!/^[0-9a-f]{6}$/.test(h)) return json(req, { error: "icao24" }, 400);
        const d = await memoizar("t" + h, 30000, async () => {
          try { return await trazaAdsbLol(env, h); }
          catch (e) { // respaldo: OpenSky (no responde desde Cloudflare ni Vercel, pero por si acaso)
            const o = await openSky(env, `/tracks/all?icao24=${h}&time=0`);
            return { fuente: "OpenSky", inicio: o.startTime, fin: o.endTime, ruta: (o.path || []).map(p => [p[1], p[2], p[3] != null ? Math.round(p[3] / 0.3048) : null, p[0]]) };
          }
        });
        return json(req, d);
      }
      if (url.pathname === "/buscar") {
        const q = (url.searchParams.get("q") || "").toUpperCase().replace(/\s+/g, "");
        if (!/^[A-Z0-9-]{2,10}$/.test(q)) return json(req, { error: "q" }, 400);
        return json(req, await memoizar("b" + q, 8000, () => buscar(env, q)));
      }
      if (url.pathname === "/foto") {
        // fotos de planespotters.net: su API exige un User-Agent descriptivo; la app muestra autor y enlace
        const h = (url.searchParams.get("hex") || "").toLowerCase();
        if (!/^[0-9a-f]{6}$/.test(h)) return json(req, { error: "hex" }, 400);
        const d = await memoizar("f" + h, 6 * 3600000, async () => {
          const res = await fetch("https://api.planespotters.net/pub/photos/hex/" + h, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8000) });
          if (!res.ok) throw new Error("planespotters " + res.status);
          return res.json();
        });
        return json(req, d, 200, { "Cache-Control": "public, max-age=21600" });
      }
      if (url.pathname === "/") return json(req, { ok: true, rutas: ["/area?lat&lon&r", "/track?icao24", "/buscar?q", "/foto?hex"], cupoAdsb, adsbAgotado: Date.now() < adsbAgotadoHasta, openskyCuenta: !!env.OPENSKY_CLIENT_ID, claveAdsb: !!env.ADSBLOL_KEY, openskyCaido: Date.now() < openskyCaidoHasta });
      return json(req, { error: "ruta" }, 404);
    } catch (e) {
      return json(req, { error: String(e.message || e), adsb: errAdsb }, 502);
    }
  },
};
