"use client";

import { useEffect, useState } from "react";
import { getProductCatalogue, type CatalogueProduct } from "./actions";

// The active product catalogue (id, code, name — nothing sensitive), kept in
// memory for the session and in localStorage between visits, so every
// product search box can filter instantly from the first keystroke. It's
// revalidated in the background at most every few minutes; a product added
// a moment ago shows up as soon as that refresh lands.

const STORAGE_KEY = "sagefinan.catalogue.v1";
const MAX_AGE_MS = 3 * 60_000;

let memory: CatalogueProduct[] | null = null;
let fetchedAt = 0;
let inflight: Promise<CatalogueProduct[]> | null = null;
const listeners = new Set<(items: CatalogueProduct[]) => void>();

function readStored(): CatalogueProduct[] | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.items) ? (parsed.items as CatalogueProduct[]) : null;
  } catch {
    return null;
  }
}

function revalidate() {
  if (inflight || Date.now() - fetchedAt < MAX_AGE_MS) return;
  inflight = getProductCatalogue()
    .then((items) => {
      memory = items;
      fetchedAt = Date.now();
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ at: fetchedAt, items }));
      } catch {
        // storage full or blocked — the in-memory copy still works
      }
      listeners.forEach((l) => l(items));
      return items;
    })
    .finally(() => {
      inflight = null;
    });
  inflight.catch(() => {});
}

export function useProductCatalogue(): CatalogueProduct[] | null {
  const [items, setItems] = useState<CatalogueProduct[] | null>(memory);

  useEffect(() => {
    if (!memory) {
      const stored = readStored();
      if (stored) memory = stored;
    }
    if (memory) setItems(memory);
    listeners.add(setItems);
    revalidate();
    const onVisible = () => document.visibilityState === "visible" && revalidate();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      listeners.delete(setItems);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return items;
}
