# Radar de aviones

Aviones en el aire en tiempo real sobre un mapa (PWA): https://cuenca87.github.io/radar-aviones/

- Posiciones ADS-B de [adsb.lol](https://adsb.lol) (ODbL), a través de un Cloudflare Worker (`proxy/worker.js`) que añade CORS.
- Ruta origen-destino y datos del avión: [adsbdb](https://www.adsbdb.com). Fotos: [planespotters.net](https://www.planespotters.net) (con autor y enlace).
- Recorrido completo del vuelo: OpenSky Network (cuando responde). Aeropuertos: [OurAirports](https://ourairports.com) (dominio público).
- Mapas base: Esri, OpenStreetMap.

Reserva en Vercel (los días de fútbol LaLiga bloquea *.workers.dev en España): https://aviones-proxy.vercel.app, `proxy/vercel/` (middleware que reutiliza `proxy/worker.js`; copiarlo dentro antes de desplegar: `npx vercel deploy --prod`). La app pasa sola a la reserva si el Worker no responde.

Proxy: `cd proxy && npx wrangler deploy` (wrangler.toml con `name = "radar-aviones-proxy"`, `main = "worker.js"`).
Secretos opcionales del Worker: `ADSBLOL_KEY`, `OPENSKY_CLIENT_ID`, `OPENSKY_CLIENT_SECRET`.
