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
    <Scope />
  </WaitForApproval>;
}

function Scope() {
  return <ul className={s.scope}>
    <li data-kind="can">List, start, stop, and control your user&apos;s phones</li>
    <li data-kind="cannot">Delete phones, change settings, or edit webhooks</li>
  </ul>;
}
