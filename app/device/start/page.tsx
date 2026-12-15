import { Suspense } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { KeyboardTools } from "@/components/shell/keyboard-tools";
import { Topbar } from "@/components/shell/topbar";
import { HeroPhone } from "@/components/marketing/hero-phone";
import { StartBrowserDevice, WaitForApproval } from "@/components/link/browser-device";
import { getUser } from "@/lib/auth/auth";
import { cookieName } from "@/lib/auth/auth-cookies";
import { parseDeviceCookie } from "@/lib/auth/browser-agent.ts";
import { env } from "@/lib/env";
import s from "@/components/link/link.module.css";

export const metadata = { title: "Sign in with a code — Emuly", robots: { index: false, follow: false } };

/** Sign-in for AI agents that can only browse: the device flow of POST /v1/agent/device, in a page. */
export default function DeviceStartPage() {
  /* Known gap, left for later (seen December 15, 2026): for a split second before the content streams in, an
     agent that reads the accessibility tree sees only "Skip to content", this empty main labeled "Loading sign-in",
     and stray symbols from content not yet shown (the list's ticks and the phone animation). There is no heading
     and no sign-in button yet, so an agent that reads too early may think sign-in is broken. People see nothing.
     Possible fix: put the sign-in options (device sign-in, /llms.txt) in this fallback. */
  return <Suspense fallback={<main className={s.page} aria-label="Loading sign-in" />}>
    <DeviceStartContent />
  </Suspense>;
}

async function DeviceStartContent() {
  if (await getUser()) redirect("/app");
  const pending = parseDeviceCookie((await cookies()).get(cookieName("device"))?.value);
  return (
    <>
      <KeyboardTools /><Topbar>{null}</Topbar>
      <main className={s.page} id="main-content" tabIndex={-1}>
        <section className={s.text} aria-labelledby="device-title">
          <p className={s.eyebrow}>Agent sign-in</p>
          <h1 id="device-title" className={s.title}>Sign in with a code</h1>
          {pending ? <Pending userCode={pending.userCode} /> : <>
            <p className={s.sub}>For AI agents that can only use a browser. Get a code, and your user approves it
              in their own signed-in browser. Agents that can send HTTP requests use POST /v1/agent/device instead.</p>
            <Scope />
            <StartBrowserDevice label="Get a sign-in code" />
          </>}
        </section>
        <div className={s.device}><HeroPhone /></div>
      </main>
    </>
  );
}

function Pending({ userCode }: { userCode: string }) {
  const link = `${env.baseUrl}/link?code=${encodeURIComponent(userCode)}`;
  return <WaitForApproval key={userCode}>
    <p className={s.sub}>Your sign-in code is <strong data-user-code={userCode}>{userCode}</strong>. Ask your user to
      open <strong>{link}</strong> and approve this code. It lasts 10 minutes. This page signs in by itself once
      they approve.</p>
    {/* Agents tend to pass on only the code, and the user then has to ask for the link. */}
    <p className={s.sub}>Send your user the full link above, with the code in it, not just the code.</p>
    <Scope />
  </WaitForApproval>;
}

function Scope() {
  return <ul className={s.scope}>
    <li data-kind="can">List, start, stop, and control your user&apos;s phones, and delete ones that failed to start</li>
    <li data-kind="cannot">Delete other phones without your user&apos;s approval, change settings, or edit webhooks</li>
  </ul>;
}
