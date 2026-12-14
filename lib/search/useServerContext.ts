"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// Loads a screen's search context (stock figures for a department and
// business day) once, keeps it in memory for the session, and refreshes it
// quietly: when it's older than `maxAgeMs` on (re)use, when the tab regains
// focus, and whenever `refresh()` is called (after posting). Searching then
// never waits on the network — it filters whatever is already loaded.
//
// Every write still re-checks stock on the server (post_requisition_batch,
// post_sales_batch, post_stock_adjustment), so a figure that went stale
// between refreshes can never let a bad posting through.

type Entry = { data: unknown; at: number; inflight?: Promise<unknown> };
const cache = new Map<string, Entry>();

function load<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const entry = cache.get(key);
  if (entry?.inflight) return entry.inflight as Promise<T>;
  const p = fetcher().then(
    (data) => {
      cache.set(key, { data, at: Date.now() });
      return data;
    },
    (e) => {
      const prev = cache.get(key);
      if (prev) cache.set(key, { data: prev.data, at: prev.at });
      else cache.delete(key);
      throw e;
    }
  );
  cache.set(key, { data: entry?.data, at: entry?.at ?? 0, inflight: p });
  return p;
}

export function useServerContext<T>(key: string | null, fetcher: () => Promise<T>, maxAgeMs = 30_000) {
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const keyRef = useRef(key);
  keyRef.current = key;

  const cached = key ? (cache.get(key)?.data as T | undefined) : undefined;
  const [data, setData] = useState<T | null>(cached ?? null);
  const [error, setError] = useState<string | null>(null);

  const fetchNow = useCallback((force: boolean) => {
    const k = keyRef.current;
    if (!k) return;
    const entry = cache.get(k);
    if (!force && entry && entry.data !== undefined && Date.now() - entry.at < maxAgeMs) return;
    load(k, () => fetcherRef.current()).then(
      (d) => {
        if (keyRef.current === k) {
          setData(d);
          setError(null);
        }
      },
      () => {
        if (keyRef.current === k) setError("Couldn't load the latest stock figures — check your connection.");
      }
    );
  }, [maxAgeMs]);

  // New key: show what's cached for it straight away (or nothing), then load.
  useEffect(() => {
    setError(null);
    setData(key ? ((cache.get(key)?.data as T | undefined) ?? null) : null);
    fetchNow(false);
  }, [key, fetchNow]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") fetchNow(false);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [fetchNow]);

  const refresh = useCallback(() => fetchNow(true), [fetchNow]);
  return { data, error, refresh };
}
