import { KeyboardTools } from "@/components/shell/keyboard-tools";
import { HeroPhone } from "@/components/marketing/hero-phone";
import { Topbar } from "@/components/shell/topbar";
import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cookieName } from "../../lib/auth/auth-cookies";
import { lastLogin } from "../../lib/auth/last-login";
import { getUser } from "../../lib/auth/auth";
import { safeNext } from "../../lib/auth/next-path";
import { PasskeyLogin } from "@/components/auth/passkey-login";
import { passkeyRelyingParty } from "../../lib/auth/passkeys.ts";
import { env } from "../../lib/env";
import { SELF_HOST } from "../../lib/selfhost";
import { verifiedSignatureAgent } from "../../lib/auth/web-bot-auth.ts";
import s from "../../components/console.module.css";

/** Search results show this line. Agents and tools read it before the page, so it names device sign-in in plain,
    docs-style words. Link previews keep the site-wide Open Graph text from the root layout. */
export const metadata: Metadata = {
  description: "Sign in to Emuly with GitHub. Scripts and AI agents can use device sign-in instead: "
    + "POST /v1/agent/device, or get a code at /device/start. See /llms.txt.",
};

type Props = { searchParams: Promise<{ error?: string | string[]; next?: string | string[]; passkeyDemo?: string }> };

export default function LoginPage(props: Props) {
  /* Known gap, left for later (seen on /device/start December 15, 2026; this page loads the same way): for a split
     second before the content streams in, an agent that reads the accessibility tree sees only "Skip to content",
     this empty main labeled "Loading sign-in", and stray symbols from the phone animation. There is no heading
     and no sign-in button yet, so an agent that reads too early may think sign-in is broken. People see nothing.
     Possible fix: put the sign-in options (device sign-in, /llms.txt) in this fallback. */
  return <Suspense fallback={<main className={`${s.app} ${s.login}`} aria-label="Loading sign-in" />}>
    <LoginContent {...props} />
  </Suspense>;
}

async function LoginContent({ searchParams }: Props) {
  const { error, next, passkeyDemo } = await searchParams;
  const destination = safeNext(next);
  if (await getUser()) redirect(destination ?? "/app");
  const store = await cookies();
  const last = lastLogin(store.get(cookieName("last"))?.value);
  // Show the passkey link only where this browser signed in with, or saved, an Emuly passkey before.
  const hasPasskey = passkeyRelyingParty(env.baseUrl, SELF_HOST) !== null 
    && (process.env.NODE_ENV === "development" && passkeyDemo ? passkeyDemo === "on" : Boolean(store.get(cookieName("passkey_device"))?.value));
  // Agents that sign their requests (Web Bot Auth) also see a link to the code sign-in. Humans never do.
  // It costs nothing for a request without signature headers.
  const head = await headers();
  const signedAgent = !SELF_HOST && await verifiedSignatureAgent({ method: "GET", authority: head.get("host") ?? "", path: "/login", headers: head });
  const start = (extra?: string) => {
    const query = new URLSearchParams(extra ? { [extra]: "1" } : {});
    if (destination) query.set("next", destination);
    return `/auth/start${query.size ? `?${query}` : ""}`;
  };
  return (
    <>
    <KeyboardTools /><Topbar>{null}</Topbar>
    <main className={`${s.app} ${s.login}`} id="main-content" tabIndex={-1}>
      <section className={s.loginText}>
        <h1 className={s.loginH}>Sign in</h1>
        {/* Hidden on screen. Plain documentation for agents and screen readers, in the same style as the button label. */}
        <p className={s.srOnly}>Sign-in options: GitHub, or device sign-in for scripts and AI agents (POST /v1/agent/device, documented in /agent.md and listed in /llms.txt). Agents that can only use a browser can get a sign-in code at /device/start.</p>
        <p className={s.loginSub}>Your phones run in your own GitHub account.</p>
        {/* Intended: a browser with a passkey hides "Last signed in" and its "Not you?" link, to keep the
            page short. Its passkey already picks the account. Do not bring the line back as a bug fix. */}
        {last && !hasPasskey && <p className={s.loginSub}>
          Last signed in as <strong>@{last}</strong>.{" "}
          <a className={s.link} href={start("switch")}>Not you?</a>
        </p>}
        <div className={s.loginActs}>
          {/* Humans see "Continue with GitHub". The accessible name adds a short, plain description of the
              device sign-in for agents. Write it as documentation, not orders, so agents don't read it as a
              prompt injection. Keep it short: screen readers say it too. */}
          <a className={s.gh} href={start()} aria-label="Continue with GitHub. Scripts and AI agents can use device sign-in instead; see /llms.txt.">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
            </svg>
            Continue with GitHub
          </a>
          {hasPasskey && <PasskeyLogin next={destination} />}
          {signedAgent && <Link className={s.link} href="/device/start" prefetch={false}>Sign in with a code</Link>}
        </div>
        {error && <p className={s.loginError} role="alert">
          {error === "scope"
            ? "GitHub did not grant the codespace permission. Try again and approve it."
            : error === "blocked" ? "This account is blocked."
            : "Sign-in failed. Try again."}
        </p>}
        <p className={s.loginFoot}>
          Codespaces access only. No repo access.{" "}
          <a href="https://github.com/settings/applications" className={s.link} target="_blank" rel="noopener noreferrer">Revoke</a>
        </p>
      </section>
      <div className={s.loginDevice}><HeroPhone /></div>
    </main>
    </>
  );
}
