// OurAirports (dominio público) -> app/aeropuertos.json: aeropuertos grandes y medianos con vuelos regulares y código IATA
// Formato: [icao, iata, nombre, municipio, lat, lon, tipo(1 grande, 2 mediano)]
const fs = require("fs");
const txt = fs.readFileSync(process.argv[2] || "datos_fuente/airports.csv", "utf8");
function filas(s) { const out = []; let f = [], c = "", q = false;
  for (let i = 0; i < s.length; i++) { const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { c += '"'; i++; } else q = false; } else c += ch; }
    else if (ch === '"') q = true; else if (ch === ",") { f.push(c); c = ""; }
    else if (ch === "\n") { f.push(c.replace(/\r$/, "")); out.push(f); f = []; c = ""; } else c += ch; }
  return out; }
const [cab, ...rs] = filas(txt); const ix = n => cab.indexOf(n);
const sal = rs.filter(r => (r[ix("type")] === "large_airport" || r[ix("type")] === "medium_airport") && r[ix("scheduled_service")] === "yes" && r[ix("iata_code")])
  .map(r => [r[ix("icao_code")] || r[ix("ident")], r[ix("iata_code")], r[ix("name")], r[ix("municipality")], +(+r[ix("latitude_deg")]).toFixed(4), +(+r[ix("longitude_deg")]).toFixed(4), r[ix("type")] === "large_airport" ? 1 : 2]);
fs.writeFileSync("app/aeropuertos.json", JSON.stringify(sal));
console.log(sal.length, "aeropuertos;", sal.filter(a => a[6] === 1).length, "grandes;", (fs.statSync("app/aeropuertos.json").size / 1024).toFixed(0), "KB;", JSON.stringify(sal.find(a => a[1] === "OVD")));
