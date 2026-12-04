import { useCallback, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import type { PermissionState } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import type { UserLocation } from '../types/fuel';

type Status = 'idle' | 'locating' | 'granted' | 'denied' | 'unsupported';
type Setter<T> = (value: T) => void;

/**
 * Opciones únicas para web y Android. La app solo necesita ubicación
 * aproximada: nunca se pide alta precisión ni se observa la posición.
 */
const GEO_OPTIONS = {
  enableHighAccuracy: false,
  timeout: 20000,
  maximumAge: 60000,
};

const PERMISSION_DENIED_MESSAGE =
  'Permiso de ubicación aproximada denegado. Actívalo en Ajustes → Aplicaciones → Litro Gasolina → Permisos → Ubicación y vuelve a pulsar «Ubicación».';

const LOCATION_DISABLED_MESSAGE =
  'Los servicios de ubicación están desactivados. Actívalos en Ajustes → Ubicación y vuelve a pulsar «Ubicación».';

const TIMEOUT_MESSAGE =
  'No se pudo obtener la ubicación a tiempo. Comprueba que los servicios de ubicación estén activos y vuelve a intentarlo.';

const WEB_PERMISSION_DENIED_MESSAGE =
  'Permiso de ubicación denegado: actívalo en el icono de la barra del navegador y vuelve a pulsar «Ubicación».';

const WEB_UNAVAILABLE_MESSAGE =
  'No se pudo obtener tu ubicación aproximada. Comprueba que los servicios de ubicación estén activos.';

const WEB_UNSUPPORTED_MESSAGE = 'Este navegador no permite obtener la ubicación.';

const GOOGLE_SERVICES_MESSAGE =
  'No se pudo usar el servicio de ubicación de Google Play. Comprueba que esté actualizado y vuelve a intentarlo.';

const MANIFEST_MESSAGE =
  'La app no tiene declarado el permiso de ubicación aproximada. Actualiza la aplicación o revisa la instalación.';

const GENERIC_MESSAGE =
  'No se pudo obtener tu ubicación aproximada. Revisa el permiso en Ajustes → Aplicaciones → Litro Gasolina → Permisos.';

/**
 * Geolocalización bajo demanda y solo aproximada.
 *
 * - Android: plugin nativo primero, con el alias `coarseLocation`. No se usa
 *   `navigator.geolocation` dentro de la APK porque el WebChromeClient de
 *   Capacitor solicita COARSE y FINE juntos.
 * - Web: `navigator.geolocation` con `enableHighAccuracy: false`.
 *
 * La posición no se envía al servidor; los cálculos son locales.
 */
export function useGeolocation() {
  const [location, setLocation] = useState<UserLocation | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  const request = useCallback(() => {
    if (inFlight.current) return;

    const insecure =
      typeof window !== 'undefined' &&
      !window.isSecureContext &&
      !Capacitor.isNativePlatform();
    if (insecure) {
      setStatus('denied');
      setError(
        'La ubicación necesita HTTPS: en local solo funciona en localhost (PC); en el móvil abre la versión desplegada (Vercel o Northflank).',
      );
      return;
    }

    inFlight.current = true;
    setStatus('locating');
    setError(null);
    const done = () => {
      inFlight.current = false;
    };

    if (Capacitor.isNativePlatform()) {
      void requestNative(setLocation, setStatus, setError).finally(done);
      return;
    }

    requestWeb(setLocation, setStatus, setError, done);
  }, []);

  const clear = useCallback(() => {
    setLocation(null);
    setStatus('idle');
    setError(null);
  }, []);

  return { location, status, error, request, clear };
}

/**
 * Ruta Android: plugin nativo de Capacitor.
 *
 * Se comprueba y solicita exclusivamente el alias `coarseLocation`, que en
 * Android corresponde a ACCESS_COARSE_LOCATION. Si el sistema ya ha denegado
 * el permiso, no se vuelve a insistir: se indica cómo cambiarlo en Ajustes.
 */
async function requestNative(
  setLocation: Setter<UserLocation | null>,
  setStatus: Setter<Status>,
  setError: Setter<string | null>,
) {
  try {
    let state = coarsePermissionState(await Geolocation.checkPermissions());

    if (state !== 'granted' && state !== 'denied') {
      state = coarsePermissionState(
        await Geolocation.requestPermissions({ permissions: ['coarseLocation'] }),
      );
    }

    if (state !== 'granted') {
      setStatus('denied');
      setError(PERMISSION_DENIED_MESSAGE);
      return;
    }

    const pos = await Geolocation.getCurrentPosition(GEO_OPTIONS);
    setLocation({ latitude: pos.coords.latitude, longitude: pos.coords.longitude });
    setStatus('granted');
    setError(null);
  } catch (err) {
    console.log('[geo] nativo falló:', describeError(err));
    const failure = nativeFailure(err);
    setStatus(failure.status);
    setError(failure.message);
  }
}

/** Ruta web: navegador, siempre sin alta precisión. */
function requestWeb(
  setLocation: Setter<UserLocation | null>,
  setStatus: Setter<Status>,
  setError: Setter<string | null>,
  done: () => void,
) {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    setStatus('unsupported');
    setError(WEB_UNSUPPORTED_MESSAGE);
    done();
    return;
  }

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      setLocation({ latitude: pos.coords.latitude, longitude: pos.coords.longitude });
      setStatus('granted');
      setError(null);
      done();
    },
    (err) => {
      console.log('[geo] web falló:', err.code, err.message);
      setStatus('denied');
      if (err.code === err.PERMISSION_DENIED) {
        setError(WEB_PERMISSION_DENIED_MESSAGE);
      } else if (err.code === err.TIMEOUT) {
        setError(TIMEOUT_MESSAGE);
      } else {
        setError(WEB_UNAVAILABLE_MESSAGE);
      }
      done();
    },
    GEO_OPTIONS,
  );
}

/**
 * Extrae el estado del alias coarseLocation. En Android 12+ puede ocurrir que
 * `location` esté denegado (sin precisión) y `coarseLocation` concedido; en ese
 * caso el permiso válido para esta app es el aproximado.
 */
function coarsePermissionState(perm: unknown): PermissionState | undefined {
  if (Array.isArray(perm)) return coarsePermissionState(perm[0]);
  if (!perm || typeof perm !== 'object') return undefined;

  const status = perm as { coarseLocation?: unknown; location?: unknown };
  const value =
    typeof status.coarseLocation === 'string' ? status.coarseLocation : status.location;

  return value === 'granted' ||
    value === 'denied' ||
    value === 'prompt' ||
    value === 'prompt-with-rationale'
    ? value
    : undefined;
}

/** Traduce los códigos del plugin nativo a mensajes diferenciados. */
function nativeFailure(err: unknown): { status: Status; message: string } {
  const code = errorCode(err);

  switch (code) {
    case 'OS-PLUG-GLOC-0003':
      return { status: 'denied', message: PERMISSION_DENIED_MESSAGE };
    case 'OS-PLUG-GLOC-0007':
    case 'OS-PLUG-GLOC-0009':
    case 'OS-PLUG-GLOC-0017':
      return { status: 'denied', message: LOCATION_DISABLED_MESSAGE };
    case 'OS-PLUG-GLOC-0010':
      return { status: 'denied', message: TIMEOUT_MESSAGE };
    case 'OS-PLUG-GLOC-0018':
      return { status: 'denied', message: MANIFEST_MESSAGE };
    case 'OS-PLUG-GLOC-0014':
    case 'OS-PLUG-GLOC-0015':
      return { status: 'denied', message: GOOGLE_SERVICES_MESSAGE };
    default:
      return { status: 'denied', message: GENERIC_MESSAGE };
  }
}

function errorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object' || !('code' in err)) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' || typeof code === 'number' ? String(code) : undefined;
}

function describeError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown };
    const code = e.code === undefined ? '' : String(e.code);
    const message = typeof e.message === 'string' ? e.message : '';
    const detail = [code, message].filter(Boolean).join(' ');
    if (detail) return detail;
  }
  return err instanceof Error ? err.message : String(err);
}
