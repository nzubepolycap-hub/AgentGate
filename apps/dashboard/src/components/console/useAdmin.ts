"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getJson } from "@/lib/api";

const KEY = "agentgate.admin";

function readToken(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null; // storage can be unavailable (private mode); the console still works per-load
  }
}

/** Holds the admin token in sessionStorage (cleared when the tab closes) and wraps authenticated calls. */
export function useAdmin() {
  const [token, setTokenState] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setTokenState(readToken());
    setReady(true);
  }, []);

  const setToken = useCallback((t: string | null) => {
    setTokenState(t);
    try {
      if (t) sessionStorage.setItem(KEY, t);
      else sessionStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
  }, []);

  const call = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      if (!token) throw new ApiError(401, "Not signed in");
      try {
        return await getJson<T>(path, { ...init, token });
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) setToken(null);
        throw e;
      }
    },
    [token, setToken],
  );

  return { token, ready, setToken, call };
}

/** Polls `load` every `ms` while mounted; keeps the last good data on transient errors. */
export function usePolling<T>(load: () => Promise<T>, ms: number, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const loadRef = useRef(load);
  loadRef.current = load;

  const refresh = useCallback(async () => {
    try {
      setData(await loadRef.current());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    const tick = () => {
      if (alive && !document.hidden) void refresh();
    };
    tick();
    const id = setInterval(tick, ms);
    return () => {
      alive = false;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms, refresh, ...deps]);

  return { data, error, loading, refresh };
}
