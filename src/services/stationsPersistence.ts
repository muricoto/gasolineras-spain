import type { StationsResult } from './fuelStationsService';

/**
 * Persistencia de la última respuesta buena de estaciones en IndexedDB.
 *
 * Por qué existe: la caché de TanStack Query vive solo en memoria, así que
 * al cerrar la app (o recargar) no quedaba nada: cualquier fallo puntual
 * de red/servidor en el siguiente arranque enseñaba la pantalla de error
 * aunque se hubieran visto datos minutos antes. IndexedDB sí aguanta los
 * ~11.500 registros normalizados (localStorage no: límite de ~5 MB).
 *
 * Todo es defensivo: si IndexedDB no está disponible (modo privado,
 * WebView antigua, cuota), se ignora en silencio y la app se comporta
 * como antes (depende solo de la red).
 */

const DB_NAME = 'litro-gasolina';
const DB_VERSION = 1;
const STORE = 'stations';
const KEY = 'last-good-stations';
/** Formato guardado: se versiona para poder descartar datos viejos. */
const FORMAT_VERSION = 1;
/** No hidratar datos absurdamente viejos como si fueran actuales. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface StoredStations {
  v: number;
  /** Cuándo se guardó (ms epoch): para no hidratar eternamente. */
  savedAt: number;
  result: StationsResult;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function idbGet(db: IDBDatabase): Promise<StoredStations | null> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(KEY);
      req.onsuccess = () => resolve((req.result as StoredStations | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbPut(db: IDBDatabase, value: StoredStations): Promise<void> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(value, KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Última respuesta buena guardada, o null si no hay una utilizable
 * (versión distinta, corrupta, vacía o demasiado vieja).
 */
export async function loadPersistedStations(): Promise<StoredStations | null> {
  const db = await openDb();
  if (!db) return null;
  const stored = await idbGet(db);
  if (!stored || stored.v !== FORMAT_VERSION) return null;
  if (!Number.isFinite(stored.savedAt) || Date.now() - stored.savedAt > MAX_AGE_MS) return null;
  const stations = stored.result?.stations;
  if (!Array.isArray(stations) || stations.length === 0) return null;
  return stored;
}

/** Guarda en segundo plano; nunca lanza ni bloquea el render. */
export function savePersistedStations(result: StationsResult): void {
  if (!result.stations || result.stations.length === 0) return;
  void (async () => {
    const db = await openDb();
    if (!db) return;
    await idbPut(db, { v: FORMAT_VERSION, savedAt: Date.now(), result });
  })();
}
