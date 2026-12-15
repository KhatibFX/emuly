"use client";
import { useEffect, useState, type RefObject } from "react";
import type { ScreenElement } from "@/lib/phone/ui-labels";

/** version names the screen. slow: the phone has no fast reader now, so each read takes 2 s of its time. */
export type ElementsTree = { version?: string; slow?: boolean; width: number; height: number; elements: ScreenElement[] };

/** Fast typing sends many inputs: read once, after the last one. The read itself waits for the new screen. */
const SETTLE_MS = 100;
/** The wait between two reads. A fast read ends only when the screen changes, or after 8 s. */
const NEXT_MS = 700;
/** The same, when a read does not wait for a change: no fast reader, or no tree. */
const IDLE_MS = 5000;
/**
 * A moving screen can fail to give a tree for a long time. Then the old elements go, so the agent can use the
 * picture. A slow read takes 2 to 3 s on a real phone, and an input during a read waits for a second one.
 */
const BLOCK_MS = 8000;

/**
 * The elements on the phone screen. `staleRef` is called on each input: the old elements are then `busy`
 * (they refuse clicks) until the next tree, because they can belong to the screen before the input.
 */
export function useScreenElements(id: string, staleRef: RefObject<(() => void) | undefined>) {
  const [tree, setTree] = useState<ElementsTree | null>(null);
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    const abort = new AbortController();
    let epoch = 0, markedAt = 0, loading = false, waiting = true, seen: string | undefined, slow = true, reading: AbortController | undefined;
    let next: ReturnType<typeof setTimeout> | undefined, limit: ReturnType<typeof setTimeout> | undefined;
    const schedule = (ms: number) => { clearTimeout(next); next = setTimeout(() => { void load(); }, ms); };
    const settle = () => { waiting = false; clearTimeout(limit); setBusy(false); };
    async function load() {
      if (loading || document.hidden) return; // The running load, or the return to the tab, schedules the next one.
      loading = true;
      const started = epoch;
      let result: ElementsTree | { unchanged: true } | null = null;
      reading = new AbortController();
      try {
        const query = seen ? `?seen=${seen}${waiting ? "&after=input" : ""}` : "";
        const response = await fetch(`/app/phones/${encodeURIComponent(id)}/ui${query}`, { cache: "no-store",
          signal: AbortSignal.any([abort.signal, reading.signal, AbortSignal.timeout(20_000)]) });
        if (response.ok) result = await response.json() as ElementsTree | { unchanged: true };
      } catch { /* The next load tries again. */ }
      loading = false;
      if (abort.signal.aborted) return;
      if (started !== epoch) { schedule(Math.max(0, markedAt + SETTLE_MS - Date.now())); return; } // An input came during the read: this tree can be old.
      if (result && "unchanged" in result) settle();
      else if (result) { seen = result.version; slow = !seen || !!result.slow; setTree(result); settle(); }
      else { seen = undefined; slow = true; if (waiting) { setTree(null); settle(); } }
      schedule(slow ? IDLE_MS : NEXT_MS);
    }
    const mark = () => {
      epoch++; markedAt = Date.now(); waiting = true;
      setBusy(true);
      clearTimeout(limit);
      limit = setTimeout(() => { seen = undefined; setTree(null); settle(); }, BLOCK_MS);
      if (!slow) reading?.abort(); // It waits for a change, maybe for seconds. The next read asks for a short wait.
      schedule(SETTLE_MS);
    };
    const visible = () => { if (!document.hidden) mark(); };
    // Taps of other agents, from the /app/events stream.
    const actions = (event: Event) => {
      const detail = (event as CustomEvent<{ phoneId?: string; actions?: unknown[] }>).detail;
      if (detail?.phoneId === id && detail.actions?.length) mark();
    };
    staleRef.current = mark;
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("emuly:actions", actions);
    void load();
    return () => {
      abort.abort(); clearTimeout(next); clearTimeout(limit);
      staleRef.current = undefined;
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("emuly:actions", actions);
    };
  }, [id, staleRef]);
  return { tree, busy };
}
