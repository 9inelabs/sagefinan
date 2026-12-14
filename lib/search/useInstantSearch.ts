"use client";

import { useMemo, useRef, useState } from "react";
import { fuzzySearch, prepare } from "./fuzzy";

// Instant product search. The whole list a screen can pick from is already
// in the browser (the cached catalogue plus that screen's stock figures,
// loaded once per department/day — see lib/search/useServerContext.ts and
// lib/catalogue/useProductCatalogue.ts), so each keystroke filters locally in
// about a millisecond instead of making a server round trip.
//
// Same return shape as the server-backed search hook it replaced, so forms
// swap one hook call for another. `searching` is only true while the list
// itself hasn't arrived yet (first visit, before the first load finishes).
export function useInstantSearch<T>(
  items: T[] | null,
  getName: (t: T) => string,
  getCode?: (t: T) => string | null | undefined,
  options: { limit?: number; bonus?: (t: T) => number } = {}
) {
  const limit = options.limit ?? 20;
  const bonusRef = useRef(options.bonus);
  bonusRef.current = options.bonus;
  const nameRef = useRef(getName);
  const codeRef = useRef(getCode);
  nameRef.current = getName;
  codeRef.current = getCode;

  const prepared = useMemo(() => (items ? prepare(items, (t) => nameRef.current(t), (t) => codeRef.current?.(t)) : null), [items]);

  const [query, setQuery] = useState("");
  // false after a pick (the box shows the picked product, not a search).
  const [active, setActive] = useState(false);
  const [override, setOverride] = useState<T[] | null>(null);

  const results = useMemo(() => {
    if (override) return override;
    if (!active || !prepared || !query.trim()) return [];
    return fuzzySearch(prepared, query, limit, bonusRef.current);
  }, [override, active, prepared, query, limit]);

  const searching = active && query.trim() !== "" && prepared === null;

  function handleChange(q: string) {
    setQuery(q);
    setActive(true);
    setOverride(null);
  }

  // Fills the box (e.g. "CODE — Name" after a pick) without searching.
  function setDisplayText(text: string) {
    setQuery(text);
    setActive(false);
    setOverride(null);
  }

  // setResults([]) hides the list until the next keystroke.
  function setResults(next: T[]) {
    if (next.length === 0) {
      setActive(false);
      setOverride(null);
    } else setOverride(next);
  }

  function reset() {
    setQuery("");
    setActive(false);
    setOverride(null);
  }

  return { query, results, searching, handleChange, setDisplayText, setResults, reset };
}
