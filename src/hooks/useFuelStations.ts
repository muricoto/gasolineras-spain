import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchStations } from '../services/fuelStationsService';
import {
  loadPersistedStations,
  savePersistedStations,
} from '../services/stationsPersistence';

const QUERY_KEY = ['fuel-stations'] as const;

/**
 * Datos de estaciones con TanStack Query.
 *
 * Política de caché (el feed del MITECO se actualiza unas pocas veces al día,
 * no en tiempo real):
 *   - staleTime 10 min: no refetch al remontar dentro de ese margen.
 *   - gcTime 60 min: conserva datos viejos para navegación fluida/offline.
 *   - refetchInterval 15 min: actualización automática mientras se navega.
 *   - Si un refetch falla, React Query conserva los datos anteriores y
 *     marca `isError` sin vaciar la pantalla (stale-while-revalidate).
 *
 * Última copia buena (IndexedDB): al montar, si no hay datos en memoria se
 * hidratan los últimos guardados (con su fecha real, para que la query nazca
 * "stale" y refetche en seguida); cada respuesta buena nueva se persiste.
 * Así, un fallo puntual de red al abrir la app muestra los últimos datos
 * conocidos en vez de la pantalla de error. `isError` solo aflora cuando no
 * hay ni datos de red ni persistidos.
 */
export function useFuelStations() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: ({ signal }) => fetchStations(signal),
    staleTime: 10 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
    refetchInterval: 15 * 60 * 1000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: 3,
    retryDelay: (attempt) => Math.min(2500 * 2 ** attempt, 30000),
  });

  // Hidrata la última copia buena guardada si empezamos sin datos.
  useEffect(() => {
    if (queryClient.getQueryData(QUERY_KEY)) return;
    let alive = true;
    void loadPersistedStations().then((saved) => {
      if (!alive || !saved) return;
      if (queryClient.getQueryData(QUERY_KEY)) return;
      const updatedAtMs = Date.parse(saved.result.updatedAt);
      queryClient.setQueryData(QUERY_KEY, saved.result, {
        updatedAt: Number.isFinite(updatedAtMs) ? updatedAtMs : saved.savedAt,
      });
    });
    return () => {
      alive = false;
    };
  }, [queryClient]);

  // Persiste cada respuesta buena nueva (en segundo plano, nunca lanza).
  const { data } = query;
  useEffect(() => {
    if (data) savePersistedStations(data);
  }, [data]);

  return {
    stations: query.data?.stations ?? [],
    updatedAt: query.data?.updatedAt ?? null,
    stale: query.data?.stale ?? false,
    warning: query.data?.warning,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError && !query.data,
    error: query.error,
    dataUpdatedAt: query.dataUpdatedAt,
    refetch: query.refetch,
  };
}
