/**
 * Litro Gasolina — capa backend/proxy.
 *
 * Por qué existe este servidor:
 * el endpoint oficial del MITECO
 * (https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/...)
 * se descarga desde servidor y se cachea. Así el frontend no depende de las
 * cabeceras CORS del Ministerio ni de que cada visitante descargue el feed
 * completo: este proxy sirve la respuesta ya preparada en el mismo origen.
 *
 * Modelo de caché (optimizado para Northflank Free: 256 MB RAM, 0.1 vCPU):
 * al refrescar (una vez cada TTL), se descarga el feed (~12 MB) y se guarda
 * PRE-SERIALIZADO:
 *   - `arrayBuf`: Buffer con el array de estaciones ya en formato JSON final.
 *   - `headFresh` / `headStale`: Buffer con la cabecera del envelope
 *     (fecha, count, updatedAt, stale[, warning]).
 *   - `gzFresh` / `gzStale`: Buffers gzip precalculados (~0,75 MB).
 * Así cada petición NO serializa 12 MB con JSON.stringify, NO los vuelve a
 * comprimir y NO mantiene el grafo de objetos parseados en memoria: se envían
 * los bytes cacheados (una sola escritura por fragmento). La respuesta HTTP es
 * byte a byte la misma que generaba `res.json()` con el mismo feed.
 *
 * Endpoints:
 *   GET /api/stations  → { fecha, count, updatedAt, stale, stations: [...] }
 *   GET /api/health    → { ok, cache, memory, ... }
 *
 * Env:
 *   MITECO_API_URL (base principal), PORT, CACHE_TTL_MS,
 *   MITECO_TIMEOUT_MS (timeout de la descarga, 30 s), REVALIDATE_CHECK_MS,
 *   MITECO_RETRY_COOLDOWN_MS (espera tras un fallo antes de reintentar, 3 min).
 *
 * Resiliencia de upstream: si un host del MITECO falla o devuelve la lista
 * vacía (200 con ListaEESSPrecio: []), se prueba el siguiente host sin tocar
 * la caché anterior (una respuesta vacía NUNCA sustituye datos buenos).
 *
 * Blindaje (v2): la validación de un feed útil se aplica en DOS sitios
 * (prepareFeed y justo antes de escribir la caché en updateCache) con una
 * función única (assertUsableFeed): mínimo absoluto de estaciones, mínimo
 * relativo frente a la caché actual y fecha (Fecha) nunca anterior a la que
 * ya se sirve. Además el último feed bueno se persiste en disco
 * (CACHE_FILE) y hay una semilla versionada (server/seed-cache.gz) para que
 * un primer arranque en plena caída del MITECO sirva datos en vez de 502.
 */
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/**
 * Hosts del MITECO por orden: el de `MITECO_API_URL` si está configurado y,
 * después, el nuevo (energia...) y el antiguo (sedeaplicaciones...). Si uno
 * falla o devuelve la lista vacía se pasa al siguiente.
 */
const MITECO_BASES = [
  ...new Set(
    [
      process.env.MITECO_API_URL,
      'https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes',
      'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes',
    ]
      .filter(Boolean)
      .map((b) => b.replace(/\/+$/, '')),
  ),
];
const MITECO_BASE = MITECO_BASES[0];
const PORT = Number(process.env.PORT ?? 3001);
const TTL_MS = Number(process.env.CACHE_TTL_MS ?? 15 * 60 * 1000);
/** Timeout total de la descarga del feed (conexión + lectura). */
const FETCH_TIMEOUT_MS = Number(process.env.MITECO_TIMEOUT_MS ?? 30 * 1000);
/** Cadencia de comprobación de revalidación programada. */
const REVALIDATE_CHECK_MS = Number(process.env.REVALIDATE_CHECK_MS ?? 60 * 1000);
/** Tras un fallo completo, no se reintenta hasta pasado este intervalo. */
const RETRY_COOLDOWN_MS = Number(process.env.MITECO_RETRY_COOLDOWN_MS ?? 3 * 60 * 1000);
/** Marcador de build para verificar despliegues desde /api/health. */
const BUILD = 'resilient-v2';
/**
 * Un feed válido de España nunca baja de ~11.000 estaciones: por debajo de
 * este mínimo absoluto es un feed sospechoso (vacío, parcial o truncado) y
 * jamás debe sustituir a la caché buena.
 */
const MIN_STATIONS = Number(process.env.MITECO_MIN_STATIONS ?? 1000);
/** Con caché previa, el feed nuevo debe traer al menos esta fracción. */
const MIN_COUNT_RATIO = 0.5;
/** Último feed bueno persistido en disco (sobrevive reinicios del proceso). */
const CACHE_FILE =
  process.env.CACHE_FILE ?? path.join(ROOT, '.cache', 'stations-cache.bin');
/** Copia semilla versionada (gzip): red de seguridad en un primer arranque. */
const SEED_FILE = process.env.SEED_FILE ?? path.join(__dirname, 'seed-cache.gz');
/** Cuando se sirve la semilla/disco se fuerza revalidación inmediata. */

/**
 * Texto exacto del `warning` en la respuesta caducada (contrato del frontend:
 * mismo texto que el backend original enviaba en la rama STALE).
 */
const STALE_WARNING =
  'No hemos podido actualizar los precios. Los datos mostrados corresponden a la última actualización disponible.';

const app = express();
app.use(cors());
// Compresión solo para el estático y /api/health. /api/stations se sirve con
// gzip precalculado en cada refresco (evita comprimir 12 MB por petición).
app.use(
  compression({
    filter: (req, res) => {
      if (req.path === '/api/stations') return false;
      const ct = res.getHeader('Content-Type');
      if (!ct) return false;
      return /^(?:text\/(?!event-stream)|application\/(?:json|javascript|xml|manifest\+json|rss\+xml|atom\+xml|problem\+json)|image\/svg\+xml)/.test(
        ct,
      );
    },
  }),
);
app.disable('x-powered-by');

/**
 * Caché en memoria del feed completo, en FORMA DE BYTES ya listos para enviar.
 * Los cuatro Buffers grandes se sustituyen juntos en cada refresco: se
 * construyen todos los nuevos primero y solo entonces se sobreescriben los
 * campos (los antiguos quedan liberados; ninguna copia persiste a medias).
 */
const cache = {
  /** Buffer del array de estaciones (JSON exacto que irá tras "stations":). */
  arrayBuf: null,
  /** Cabeceras del envelope: `{"fecha":..,"count":..,"updatedAt":..,"stale":false,"stations":` */
  headFresh: null,
  /** Cabecera de la variante caducada: `{"fecha":..,"count":..,"updatedAt":..,"stale":true,"warning":"..","stations":` */
  headStale: null,
  /** Gzip precalculado de la respuesta completa (fresh y stale). */
  gzFresh: null,
  gzStale: null,
  /** ETags de cada variante (hash del gzip). */
  etagFresh: null,
  etagStale: null,
  /** Fecha oficial del feed (campo `Fecha`, ej. "27/09/2026 14:06:30"). */
  fecha: null,
  /** Cuándo se descargó (ms epoch). */
  fetchedAt: 0,
  /** Promesa de revalidación en curso (evita descargas simultáneas). */
  inflight: null,
  /** Último intento de descarga (ms epoch) y último fallo completo. */
  lastAttemptAt: 0,
  lastFailureAt: 0,
  /** Mensaje del último fallo completo y racha de fallos (diagnóstico). */
  lastError: null,
  consecutiveFailures: 0,
  /** Origen de los datos actuales: 'upstream' | 'disk' | 'seed' | null. */
  source: null,
  count: 0,
};

/* ------------------------------------------------------------------ */
/* Descarga del feed                                                    */
/* ------------------------------------------------------------------ */

/**
 * Descarga el feed del MITECO como ArrayBuffer (bytes, sin string de 12 MB
 * en el heap de V8). Con timeout total de FETCH_TIMEOUT_MS
 * (AbortSignal.timeout cancela conexión y lectura) para que nunca quede una
 * promesa bloqueada indefinidamente.
 */
async function fetchFeed(base = MITECO_BASE) {
  const url = `${base}/EstacionesTerrestres/`;
  let res;
  try {
    res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'FuelEspana/1.0 (+proxy; datos MITECO)',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    if (err.name === 'TimeoutError') {
      throw new Error(`MITECO no respondió en ${Math.round(FETCH_TIMEOUT_MS / 1000)} s`);
    }
    throw new Error(`No se pudo conectar con MITECO: ${err.message}`);
  }
  if (!res.ok) {
    // Consumir el cuerpo para liberar el socket aunque sea un error.
    res.text().catch(() => {});
    throw new Error(`MITECO respondió ${res.status} ${res.statusText}`);
  }
  try {
    return Buffer.from(await res.arrayBuffer()); // vista sobre los bytes; sin copia
  } catch (err) {
    throw new Error(`No se pudo leer la respuesta del MITECO: ${err.message}`);
  }
}

/**
 * Camino rápido (extracción SIN parsear todo el feed): localiza el array de
 * estaciones sobre los bytes, su token `Fecha` y el número de elementos,
 * y produce el Buffer final en una pasada (reemplaza las barras escapadas
 * `\/` del MITECO por `/`, que es como JSON.stringify las serializa: el
 * resultado es byte a byte el mismo que generaba res.json()).
 * Devuelve null si el formato no es el esperado → el invocador cae al camino
 * de compatibilidad (parse completo, igual que el backend original).
 */
function scanFeedFast(src) {
  const key = Buffer.from('"ListaEESSPrecio":', 'latin1');
  const keyIdx = src.indexOf(key);
  if (keyIdx === -1 || keyIdx === 0 || keyIdx > 4096) return null;

  let i = keyIdx + key.length;
  while (i < src.length && (src[i] === 32 || src[i] === 9 || src[i] === 10 || src[i] === 13)) i++;
  if (i >= src.length || src[i] !== 0x5b) return null; // '['
  const arrStart = i;

  // Token `Fecha` en la cabecera previa al array (trozo pequeño y acotado).
  const m = src
    .subarray(0, keyIdx)
    .toString('utf8')
    .match(/"Fecha"\s*:\s*(null|"(?:[^"\\]|\\.)*")/);
  if (!m) return null;
  let fecha;
  try {
    fecha = m[1] === 'null' ? null : JSON.parse(m[1]);
  } catch {
    return null;
  }

  // Escaneo por profundidad hasta el `]` que cierra el array (respeta
  // cadenas y escapes). `count`: objetos del primer nivel del array.
  let depth = 0;
  let count = 0;
  let arrEnd = -1;
  let inStr = false;
  let esc = false;
  for (; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === 92) esc = true; // backslash
      else if (c === 34) inStr = false; // comilla
      continue;
    }
    if (c === 34) { inStr = true; continue; } // comilla
    if (c === 91) { depth++; continue; } // [
    if (c === 93) { // ]
      depth--;
      if (depth === 0) { arrEnd = i; break; }
      continue;
    }
    if (c === 123) { // {
      if (depth === 1) count++;
      depth++;
      continue;
    }
    if (c === 125) { depth--; continue; } // }
  }
  if (arrEnd === -1 || count === 0) return null;

  // Pasada 1 — validación estricta de la región del array + conteo de los
  // pares `\/` que la reescritura convertirá en `/`. Los escapes se consumen
  // en UNIDADES (5c + byte siguiente), lo que resuelve la paridad de las
  // barras invertidas por construcción (`\\` nunca se lee como `\/`).
  // Se rechaza (→ camino de compatibilidad) y así el backend original
  // garantiza los bytes exactos ante:
  //   - `\uXXXX`  → el original lo serializaría distinto (no canónico),
  //   - escapes inválidos (p. ej. `\d`),
  //   - caracteres de control crudos,
  //   - estructura rota (string sin cerrar a mitad del array).
  let pairs = 0;
  {
    let j = arrStart + 1;
    let inStr = false;
    let bad = false;
    while (j < arrEnd && !bad) {
      const c = src[j];
      if (!inStr) {
        if (c === 0x22) { inStr = true; j++; continue; } // abre string
        // fuera de los strings solo estructura y whitespace JSON
        if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d && c !== 0x20) { bad = true; break; }
        j++;
        continue;
      }
      if (c === 0x22) { inStr = false; j++; continue; } // cierra string
      if (c === 0x5c) { // inicia un escape: se consume la unidad completa
        const n = j + 1 < src.length ? src[j + 1] : -1;
        if (n === 0x2f) { pairs++; j += 2; continue; } // \/ → se compactará
        if (
          n === 0x22 || n === 0x5c || n === 0x62 || n === 0x66 ||
          n === 0x6e || n === 0x72 || n === 0x74
        ) { j += 2; continue; } // " \ b f n r t → unidades canónicas
        bad = true; break; // \uXXXX u otro escape no canónico/inválido
      }
      if (c < 0x20) { bad = true; break; } // control crudo dentro de string
      j++;
    }
    if (bad || inStr) return null; // no es el JSON canónico esperado
  }

  // Pasada 2 — copia con las mismas unidades de escape: cada `\/` genuino
  // (y solo él) pasa de 2 bytes a la barra simple `/` que JSON.stringify
  // produce; las demás unidades se copian literalmente.
  const out = Buffer.allocUnsafe(arrEnd - arrStart + 1 - pairs);
  out[0] = 0x5b; // arco '['
  let w = 1;
  for (let j = arrStart + 1; j < arrEnd; ) {
    const c = src[j];
    if (c === 0x5c) { // unidad de escape (ya validada en la pasada 1)
      const n = j + 1 < arrEnd ? src[j + 1] : -1;
      if (n === 0x2f) { out[w++] = 0x2f; j += 2; continue; } // \/ → /
      out[w++] = c;
      out[w++] = n;
      j += 2;
      continue;
    }
    out[w++] = c;
    j++;
  }
  out[w++] = 0x5d; // arco ']'
  if (w !== out.length) return null; // paranoia: dimensiones exactas

  // Comprobación de muestra: si el primer objeto no es byte-idéntico a su
  // JSON.stringify, el pequeño formato no es el clásico → camino completo.
  if (out.length > 2) {
    const first = 1; // tras '[' viene '{'
    if (out[first] !== 0x7b) return null; // '{'
    let d = 0;
    let str = false;
    let escq = false;
    let end = -1;
    for (let j = first; j < out.length; j++) {
      const c = out[j];
      if (str) {
        if (escq) escq = false;
        else if (c === 92) escq = true;
        else if (c === 34) str = false;
        continue;
      }
      if (c === 34) { str = true; continue; }
      if (c === 123) d++;
      else if (c === 125) {
        d--;
        if (d === 0) { end = j; break; }
      }
    }
    if (end === -1) return null;
    try {
      const sample = out.subarray(first, end + 1).toString('utf8');
      if (JSON.stringify(JSON.parse(sample)) !== sample) return null;
    } catch {
      return null;
    }
  }
  return { arrayBuf: out, count, fecha };
}

/** Gzip por streaming de una lista de Buffers (sin concatenar 12 MB). */
function gzipPieces(pieces) {
  return new Promise((resolve, reject) => {
    const gz = zlib.createGzip();
    const chunks = [];
    gz.on('data', (c) => chunks.push(c));
    gz.on('error', reject);
    gz.on('end', () => resolve(Buffer.concat(chunks)));
    for (const piece of pieces) gz.write(piece);
    gz.end();
  });
}

/** Weak-ETag barato y estable por refresco (hash del gzip, 0,75 MB). */
function makeEtag(buf) {
  return `W/"${crypto.createHash('sha1').update(buf).digest('hex')}"`;
}

/** Cabecera del envelope hasta <"stations":, en el mismo orden de claves
 * (fecha, count, updatedAt, stale[, warning]) que usaba res.json(). */
function envelopeHead(base, stale) {
  const obj = stale
    ? { ...base, stale: true, warning: STALE_WARNING }
    : { ...base, stale: false };
  // JSON.stringify(obj) termina en `}`; se sustituye por `,"stations":`.
  return Buffer.from(JSON.stringify(obj).slice(0, -1) + ',"stations":');
}

/**
 * Tupla comparable de la `Fecha` del MITECO ("27/09/2026 14:06:30", hora
 * peninsular) para detectar retrocesos: null si no se puede interpretar.
 * Comparar por componentes de hora local basta para ordenar feeds
 * publicados con horas de diferencia (el caso de un rollback/truncado).
 */
function fechaTuple(fecha) {
  if (!fecha) return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})[ ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(fecha).trim());
  if (!m) return null;
  return [Number(m[3]), Number(m[2]), Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
}

function tupleLess(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

/**
 * Único criterio de "feed utilizable", aplicado a AMBOS caminos (rápido y
 * parse completo) y repetido en updateCache justo antes de escribir la
 * caché: aunque un camino futuro olvide validar, el punto de escritura no
 * acepta nunca un feed vacío/parcial/retrocedido. Lanza si no es usable.
 */
function assertUsableFeed({ count, fecha }) {
  if (!Number.isFinite(count) || count < MIN_STATIONS) {
    throw new Error(
      `Respuesta del MITECO con solo ${count ?? 0} estaciones (mínimo ${MIN_STATIONS}): feed sospechoso, se conserva la caché`,
    );
  }
  if (cache.count && count < cache.count * MIN_COUNT_RATIO) {
    throw new Error(
      `Respuesta del MITECO con ${count} estaciones frente a ${cache.count} en caché: feed parcial, se conserva la caché`,
    );
  }
  if (cache.fecha) {
    const nueva = fechaTuple(fecha);
    const actual = fechaTuple(cache.fecha);
    if (!nueva) {
      throw new Error('Respuesta del MITECO sin fecha interpretable: se conserva la caché');
    }
    if (actual && tupleLess(nueva, actual)) {
      throw new Error(
        `Respuesta del MITECO con fecha anterior (${fecha} < ${cache.fecha}): se conserva la caché`,
      );
    }
  }
}

/**
 * Valida y prepara los bytes de un feed (camino rápido o parse completo).
 * Una lista vacía es un FALLO del upstream, no un feed válido: el host nuevo
 * del MITECO ha llegado a responder 200 con `ListaEESSPrecio: []`, y aceptar
 * eso sobrescribía la caché buena con 0 estaciones.
 */
function prepareFeed(src) {
  const scan = scanFeedFast(src);
  if (scan) {
    assertUsableFeed(scan);
    return { arrayBuf: scan.arrayBuf, count: scan.count, fecha: scan.fecha, fast: true };
  }
  console.warn('[proxy] formato del feed no reconocido por el camino rápido; usando parse completo');
  // Camino de compatibilidad: exactamente la validación y la serialización
  // del backend original (produce bytes idénticos).
  const json = JSON.parse(src.toString('utf8'));
  if (!json || !Array.isArray(json.ListaEESSPrecio)) {
    throw new Error('Respuesta inesperada del MITECO (sin ListaEESSPrecio)');
  }
  if (json.ListaEESSPrecio.length === 0) {
    throw new Error('Respuesta vacía del MITECO (0 estaciones)');
  }
  const prepared = {
    arrayBuf: Buffer.from(JSON.stringify(json.ListaEESSPrecio), 'utf8'),
    count: json.ListaEESSPrecio.length,
    fecha: json.Fecha ?? null,
    fast: false,
  };
  assertUsableFeed(prepared);
  return prepared;
}

/* ------------------------------------------------------------------ */
/* Persistencia en disco + semilla                                      */
/*                                                                      */
/* Formato de un único fichero: línea de metadatos JSON                 */
/* ({fecha,count,fetchedAt}) + '\n' + bytes del array de estaciones.    */
/* El mismo formato sirve para CACHE_FILE (runtime) y para la semilla   */
/* gzip versionada en el repo (server/seed-cache.gz).                    */
/* ------------------------------------------------------------------ */

function cacheFileBytes(meta, arrayBuf) {
  return Buffer.concat([Buffer.from(`${JSON.stringify(meta)}\n`, 'utf8'), arrayBuf]);
}

let diskWarned = false;
/** Persiste la caché recién instalada. Nunca lanza: un FS de solo lectura
 * (o lleno) no debe tumbar un refresco bueno; la RAM sigue sirviendo. */
async function persistCache(meta) {
  try {
    await fs.promises.mkdir(path.dirname(CACHE_FILE), { recursive: true });
    const tmp = `${CACHE_FILE}.tmp`;
    await fs.promises.writeFile(tmp, cacheFileBytes(meta, cache.arrayBuf));
    await fs.promises.rename(tmp, CACHE_FILE);
  } catch (err) {
    if (!diskWarned) {
      diskWarned = true;
      console.error('[proxy] no se pudo persistir la caché en disco (se repite en silencio):', err.message);
    }
  }
}

/**
 * Instala los bytes de un fichero persistido/semilla COMO caché inicial.
 * Solo si la caché está vacía (una descarga buena ya en curso siempre gana)
 * y solo si los metadatos superan el mínimo de estaciones: un fichero
 * corrupto o vacío se ignora y se sigue con la precarga normal.
 */
async function installCacheBytes(bytes, source) {
  if (cache.arrayBuf !== null) return false;
  const nl = bytes.indexOf(0x0a);
  if (nl <= 0) return false;
  let meta;
  try {
    meta = JSON.parse(bytes.subarray(0, nl).toString('utf8'));
  } catch {
    return false;
  }
  const arrayBuf = Buffer.from(bytes.subarray(nl + 1));
  if (!meta || !Number.isFinite(meta.count) || meta.count < MIN_STATIONS) return false;
  if (arrayBuf.length < 2 || arrayBuf[0] !== 0x5b || arrayBuf[arrayBuf.length - 1] !== 0x5d) return false;

  const fetchedAt = Number.isFinite(meta.fetchedAt) ? meta.fetchedAt : 0;
  const envelope = {
    fecha: meta.fecha ?? null,
    count: meta.count,
    updatedAt: new Date(fetchedAt || Date.now()).toISOString(),
  };
  const headFresh = envelopeHead(envelope, false);
  const headStale = envelopeHead(envelope, true);
  const gzFresh = await gzipPieces([headFresh, arrayBuf, '}']);
  const gzStale = await gzipPieces([headStale, arrayBuf, '}']);
  if (cache.arrayBuf !== null) return false; // llegó una descarga buena entretanto

  cache.arrayBuf = arrayBuf;
  cache.headFresh = headFresh;
  cache.headStale = headStale;
  cache.gzFresh = gzFresh;
  cache.gzStale = gzStale;
  cache.etagFresh = makeEtag(gzFresh);
  cache.etagStale = makeEtag(gzStale);
  cache.fecha = envelope.fecha;
  cache.count = meta.count;
  cache.fetchedAt = fetchedAt;
  cache.source = source;
  return true;
}

/**
 * Al arrancar: primero el disco (último feed bueno que el propio servidor
 * descargó), después la semilla versionada. Así, aunque el MITECO esté
 * caído/vacío en el primer arranque, el servicio sirve datos (stale) en
 * vez de 502 mientras revalida en segundo plano.
 */
async function loadPersistedCache() {
  try {
    const data = await fs.promises.readFile(CACHE_FILE);
    if (await installCacheBytes(data, 'disk')) {
      console.log(`[proxy] caché inicial desde disco: ${cache.count} estaciones (${cache.fecha ?? 'sin fecha'})`);
      return;
    }
  } catch {
    /* sin caché en disco: se prueba la semilla */
  }
  try {
    const gz = await fs.promises.readFile(SEED_FILE);
    const data = zlib.gunzipSync(gz);
    if (await installCacheBytes(data, 'seed')) {
      console.log(`[proxy] caché inicial desde semilla: ${cache.count} estaciones (${cache.fecha ?? 'sin fecha'})`);
    }
  } catch {
    /* sin semilla legible: se depende solo de la precarga */
  }
}

/**
 * Descarga, prepara y sobreescribe la caché probando los hosts de
 * MITECO_BASES en orden. Nunca toca los campos actuales hasta que TODAS las
 * piezas nuevas están listas: si algo falla, la caché anterior sigue intacta
 * (se sigue sirviendo stale según la ruta).
 */
async function updateCache() {
  const errors = [];
  for (const base of MITECO_BASES) {
    let prepared;
    try {
      prepared = prepareFeed(await fetchFeed(base));
    } catch (err) {
      errors.push(`${base}: ${err.message}`);
      continue;
    }

    const { arrayBuf, count, fecha, fast } = prepared;

    // Última línea de defensa ANTES de escribir la caché: el mismo criterio
    // único que en prepareFeed, aplicado en el punto de escritura.
    assertUsableFeed(prepared);

    // Los bytes descargados ya no se necesitan: liberarlos antes del gzip.
    const fetchedAt = Date.now();
    const envelope = { fecha, count, updatedAt: new Date(fetchedAt).toISOString() };
    const headFresh = envelopeHead(envelope, false);
    const headStale = envelopeHead(envelope, true);
    const gzFresh = await gzipPieces([headFresh, arrayBuf, '}']);
    const gzStale = await gzipPieces([headStale, arrayBuf, '}']);

    // Sustitución de la caché: los Buffers precedentes dejan de estar
    // referenciados y quedan liberados para el GC (ninguna copia diluida).
    cache.arrayBuf = arrayBuf;
    cache.headFresh = headFresh;
    cache.headStale = headStale;
    cache.gzFresh = gzFresh;
    cache.gzStale = gzStale;
    cache.etagFresh = makeEtag(gzFresh);
    cache.etagStale = makeEtag(gzStale);
    cache.fecha = fecha;
    cache.count = count;
    cache.fetchedAt = fetchedAt;
    cache.source = 'upstream';

    // Persiste el feed bueno para sobrevivir reinicios (no bloquea: los
    // errores de disco se registran una vez y la caché en RAM ya sirve).
    persistCache({ fecha, count, fetchedAt });

    return {
      count,
      fecha,
      fast,
      base,
      gzBytes: gzFresh.length,
      arrayBytes: arrayBuf.length,
    };
  }
  throw new Error(`MITECO no disponible en ningún host (${errors.join(' | ')})`);
}

/**
 * Revalidación con reintento y backoff. Descargas simultáneas no existen:
 * si ya hay una `inflight` se devuelve. Cada intento tiene timeout propio y,
 * si todos fallan, la caché anterior queda intacta.
 */
function refreshCache(opts = {}) {
  const { attempts = 1, backoffMs = 2000 } = opts;
  if (cache.inflight) return cache.inflight;
  // Tras un fallo completo se espera RETRY_COOLDOWN_MS: sin esto, cada
  // petición (o el temporizador cada minuto) martillearía al MITECO caído.
  // EXCEPCIÓN: sin ningún dato que servir, un intento real vale más que el
  // enfriamiento (artificialmente corto además si la precarga falló hace
  // segundos): se intenta igualmente y la deduplicación `inflight` evita
  // descargas simultáneas.
  if (
    cache.arrayBuf !== null &&
    cache.lastFailureAt &&
    Date.now() - cache.lastFailureAt < RETRY_COOLDOWN_MS
  ) {
    return Promise.reject(new Error('MITECO no disponible (reintento aplazado)'));
  }
  const run = (async () => {
    let lastErr;
    cache.lastAttemptAt = Date.now();
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) {
        await new Promise((r) => setTimeout(r, backoffMs * 2 ** (attempt - 2)));
      }
      try {
        const result = await updateCache();
        cache.lastFailureAt = 0;
        cache.lastError = null;
        cache.consecutiveFailures = 0;
        return result;
      } catch (err) {
        lastErr = err;
        if (attempt < attempts) {
          console.error(`[proxy] intento ${attempt}/${attempts} falló:`, err.message);
        }
      }
    }
    cache.lastFailureAt = Date.now();
    cache.lastError = lastErr ? lastErr.message : 'error desconocido';
    cache.consecutiveFailures++;
    throw lastErr;
  })();
  const wrapped = run.finally(() => {
    if (cache.inflight !== null && cache.inflight !== wrapped) return;
    cache.inflight = null;
  });
  cache.inflight = wrapped;
  return wrapped;
}

/**
 * Revalidación programada: cada REVALIDATE_CHECK_MS se comprueba si toca;
 * nunca lanza descargas simultáneas (inflight), respeta el TTL y no se
 * ejecuta si hay datos frescos. `unref()` no impide cerrar el proceso.
 */
const revalidationTimer = setInterval(() => {
  if (cache.inflight) return;
  // Sin datos (precarga fallida al arrancar) también se reintenta.
  const due =
    (cache.arrayBuf === null || Date.now() - cache.fetchedAt >= TTL_MS) &&
    Date.now() - cache.lastAttemptAt >= RETRY_COOLDOWN_MS;
  if (!due) return;
  refreshCache({ attempts: 2, backoffMs: 2000 }).catch((err) => {
    console.error('[proxy] revalidación programada fallida:', err.message);
  });
}, REVALIDATE_CHECK_MS);
revalidationTimer.unref();

/* ------------------------------------------------------------------ */
/* API                                                                  */
/* ------------------------------------------------------------------ */

/**
 * Negociación gzip simplificada: exactamente lo que este endpoint puede
 * ofrecer (gzip precalculado vs identidad). `*` equivale a gzip, como
 * hacía el middleware `compression` antes.
 */
function acceptsGzip(req) {
  const raw = req.headers['accept-encoding'];
  if (!raw) return false;
  let wants = false;
  for (const part of raw.split(',')) {
    const [tok, ...params] = part.trim().split(';');
    let q = 1;
    for (const p of params) {
      const m = /^\s*q=([\d.]+)/i.exec(p);
      if (m) q = Number.parseFloat(m[1]);
    }
    const t = tok.trim().toLowerCase();
    if (q <= 0 || Number.isNaN(q)) {
      if (t === 'gzip') return false; // el cliente excluye gzip explícitamente
    } else if (t === 'gzip' || t === '*') {
      wants = true;
    }
  }
  return wants;
}

/** Si-None-Match → ¿el etag cacheado lo satisface? */
function ifNoneMatch(req, etag) {
  const inm = req.headers['if-none-match'];
  if (!inm) return false;
  const list = inm.split(',').map((s) => s.trim());
  return list.includes('*') || list.includes(etag);
}

/** Envía /api/stations leyendo los Buffers precalculados (sin serializar). */
function sendStations(req, res, mode /* 'HIT' | 'STALE' | 'MISS' */) {
  const fresh = mode !== 'STALE';
  const head = fresh ? cache.headFresh : cache.headStale;
  const gz = fresh ? cache.gzFresh : cache.gzStale;
  const etag = fresh ? cache.etagFresh : cache.etagStale;
  const bytes = head.length + cache.arrayBuf.length + 1; // + '{' final

  res.setHeader('X-Cache', mode);
  // stale-while-revalidate largo: la caché HTTP del navegador/proxy
  // conserva la última copia buena horas si el origen falla después.
  res.setHeader(
    'Cache-Control',
    mode === 'STALE'
      ? 'public, max-age=60, stale-while-revalidate=86400'
      : 'public, max-age=300, stale-while-revalidate=86400',
  );
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('ETag', etag);

  if (req.method === 'HEAD') return res.end();

  if (ifNoneMatch(req, etag)) return res.status(304).end();

  if (acceptsGzip(req)) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', gz.length);
    return res.end(gz);
  }
  res.setHeader('Content-Length', bytes);
  res.write(head);
  res.write(cache.arrayBuf);
  return res.end('}');
}

app.get('/api/health', (_req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    service: 'fuel-espana-proxy',
    build: BUILD,
    mitecoBase: MITECO_BASE,
    mitecoBases: MITECO_BASES,
    node: process.version,
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    memory: {
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      externalBytes: mem.external,
      arrayBufferBytes: mem.arrayBuffers,
    },
    cache: {
      hasData: cache.arrayBuf !== null,
      source: cache.source,
      fetchedAt: cache.fetchedAt ? new Date(cache.fetchedAt).toISOString() : null,
      feedFecha: cache.fecha,
      ttlMs: TTL_MS,
      stationsCount: cache.count,
      stationsBytes: cache.arrayBuf ? cache.arrayBuf.length : null,
      gzipBytes: cache.gzFresh ? cache.gzFresh.length : null,
      lastAttemptAt: cache.lastAttemptAt ? new Date(cache.lastAttemptAt).toISOString() : null,
      lastFailureAt: cache.lastFailureAt ? new Date(cache.lastFailureAt).toISOString() : null,
      lastError: cache.lastError,
      consecutiveFailures: cache.consecutiveFailures,
      refreshing: cache.inflight !== null,
    },
  });
});

app.get('/api/stations', async (req, res) => {
  const age = Date.now() - cache.fetchedAt;
  const hasData = cache.arrayBuf !== null;

  let mode;
  if (hasData && age < TTL_MS) {
    // 1) Caché fresca → servir directamente (cero CPU de serialización).
    mode = 'HIT';
  } else if (hasData) {
    // 2) Caché caducada pero existente → servir stale y revalidar en fondo
    //    con reintentos; si MITECO falla, estos datos siguen respondiendo.
    mode = 'STALE';
    refreshCache({ attempts: 2, backoffMs: 2000 }).catch((err) => {
      console.error('[proxy] revalidación en segundo plano fallida:', err.message);
    });
  } else {
    // 3) Sin caché → esperar a la descarga (con timeout del propio fetch).
    //    Dos intentos con backoff: quien espera sin datos merece más que el
    //    intento único de la precarga.
    mode = 'MISS';
    try {
      await refreshCache({ attempts: 2, backoffMs: 2000 });
    } catch (err) {
      console.error('[proxy] MITECO no disponible:', err.message);
      return res.status(502).json({
        error: 'UPSTREAM_UNAVAILABLE',
        message:
          'No hemos podido actualizar los precios (MITECO no responde). Inténtalo de nuevo en unos minutos.',
      });
    }
  }

  sendStations(req, res, mode);
});

// En producción sirve el frontend compilado (dist/). Solo `/` (con o sin
// query params de filtros) es una página real de la SPA: el resto de rutas
// devuelven 404 real (con la página 404.html si existe) para no generar
// "soft 404s" en Google. Los archivos estáticos los sirve express.static.
const distDir = path.join(ROOT, 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir, { maxAge: '1h', index: false }));
  const indexHtml = path.join(distDir, 'index.html');
  const notFoundHtml = path.join(distDir, '404.html');
  app.get('*', (req, res) => {
    if (req.path === '/' || req.path === '/index.html') {
      return res.sendFile(indexHtml);
    }
    if (fs.existsSync(notFoundHtml)) {
      return res.status(404).sendFile(notFoundHtml);
    }
    return res.status(404).send('404 — página no encontrada');
  });
}

app.listen(PORT, async () => {
  console.log(`[proxy] escuchando en http://localhost:${PORT} (build ${BUILD})`);
  console.log(`[proxy] MITECO bases: ${MITECO_BASES.join(' -> ')} (timeout ${Math.round(FETCH_TIMEOUT_MS / 1000)} s, cooldown reintento ${Math.round(RETRY_COOLDOWN_MS / 1000)} s)`);
  // 1) Restaura el último feed bueno (disco o semilla) ANTES de tocar la
  //    red: si el MITECO está caído/vacío en el arranque, se sirve stale
  //    en vez de 502. 2) Precarga con reintentos para que la primera
  //    visita sea rápida cuando el upstream responda.
  await loadPersistedCache().catch((err) =>
    console.error('[proxy] no se pudo restaurar la caché persistida:', err.message),
  );
  refreshCache({ attempts: 3, backoffMs: 3000 })
    .then((json) =>
      console.log(`[proxy] caché inicial: ${json.count} estaciones desde ${json.base}, gzip ${json.gzBytes} B (${json.arrayBytes} B sin comprimir, modo ${json.fast ? 'rápido' : 'compatibilidad'})`),
    )
    .catch((err) => console.error('[proxy] precarga fallida (se reintentará bajo demanda):', err.message));
});
