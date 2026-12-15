"use client";
import { useActionState, useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { pollBrowserDevice, startBrowserDevice, type BrowserDevicePoll, type BrowserDeviceStart } from "@/app/actions/browser-device";
import s from "@/components/link/link.module.css";

const EMPTY: BrowserDeviceStart = { ok: false, message: "" };
const POLL_MS = 5_000;

/** The "Get a sign-in code" button. Success re-renders the page with the code. */
export function StartBrowserDevice({ label }: { label: string }) {
  const [state, start, starting] = useActionState(startBrowserDevice, EMPTY);
  return <>
    <form action={start} className={s.actions}>
      <button type="submit" className={s.primary} disabled={starting}>{starting ? "Getting a code…" : label}</button>
    </form>
    {state.message && <p className={s.error} role="alert">{state.message}</p>}
  </>;
}

const ENDED: Record<Exclude<BrowserDevicePoll["status"], "pending" | "approved">, string> = {
  denied: "Your user denied this sign-in.",
  expired: "This code expired or was already used.",
  none: "This code expired or was already used.",
};

/** Checks every few seconds whether the user approved the code, then opens the console.
    `children` is the code and its instructions: they go away when the code is over. */
export function WaitForApproval({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [status, setStatus] = useState<BrowserDevicePoll["status"]>("pending");
  useEffect(() => {
    if (status !== "pending") return;
    let stopped = false;
    const check = async () => {
      const next = await pollBrowserDevice().catch(() => ({ status: "pending" as const }));
      if (stopped) return;
      if (next.status === "approved") { stopped = true; clearInterval(timer); router.replace("/app"); }
      setStatus(next.status);
    };
    const timer = setInterval(() => { void check(); }, POLL_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [status, router]);
  if (status === "pending") return <>{children}<p className={s.foot} role="status">Waiting for approval. This page checks every 5 seconds.</p></>;
  if (status === "approved") return <p className={s.foot} role="status">Approved. Opening the console…</p>;
  return <>
    <p className={s.error} role="alert">{ENDED[status]}</p>
    <StartBrowserDevice label="Get a new code" />
  </>;
}
