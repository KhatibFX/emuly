import { asyncDb } from "../../../../../lib/data/async-db";
import Link from "next/link";
import { shortMessage } from "../../../../../lib/shared/short-message";
import { PHONE_TABS } from "../../../../../lib/shared/keyboard";
import { idleLabel } from "../../../../../lib/shared/idle";
import { machineRows } from "../../../../../lib/shared/machine-specs";
import { phoneStatus } from "../../../../../lib/phone/phone-status";
import Loading from "./loading";
import { Suspense } from "react";
import { notFound } from "next/navigation";
import { requireUser } from "../../../../../lib/auth/auth";
import { findPhone, listPhones, phoneEvents, type Phone } from "../../../../../lib/phone/phones";
import { KeyboardTools } from "@/components/shell/keyboard-tools";
import { lastSyncError, syncPhoneStateLater } from "../../../../../lib/phone/phone-control";
import { SyncNotice } from "@/components/shell/sync-notice";
import { PhoneMutation, PhoneRefresh, RetryBoot } from "@/components/phone/phone-mutations";
import { PhoneScreen, AndroidElapsed } from "@/components/phone/phone-screen";
import s from "../../../../../components/console.module.css";
import { Topbar, Avatar } from "@/components/shell/topbar";
import { Tabs, type Tab } from "@/components/ui/tabs";
import { PhoneLog } from "@/components/phone/phone-log";
import { ACTIVE_STATES, viewVersion } from "../../../../../lib/phone/view-version";
import { DangerPanel } from "@/components/phone/danger-panel";
import { Pill } from "@/components/ui/pill";
import { streamQuality } from "../../../../../lib/shared/display-settings";
import { starPrompt } from "../../../../../lib/shared/star-prompt";
import { StarPrompt } from "@/components/phone/star-prompt";
import { REPO_URL } from "../../../../../lib/site-content";
import { PhoneApps } from "@/components/phone/phone-apps";
import { installPushOn } from "../../../../../lib/phone/install-view";
import { linksPushOn } from "../../../../../lib/phone/links-state";
import { storedLinks } from "../../../../../lib/phone/links-events";
import { runnerEventsUrl } from "../../../../../lib/phone/runner-events";
import { HostSpecs } from "@/components/phone/host-specs";
import { StorageNotice } from "@/components/phone/storage-notice";
import { visibleStorageState } from "@/lib/phone/storage-state";
import { PhoneLinks } from "@/components/phone/phone-links";
import { AgentTasks } from "@/components/phone/agent-tasks";
import { env } from "../../../../../lib/env";
import { devicePreset, isWide, screenAspect } from "../../../../../lib/shared/device-presets";

// A Stop server action may call the runner three times, up to 80 s each.
export const maxDuration = 300;

/** Board block 03 — the live screen. Stage left, log right, tabs on top.
    Also board 04: the Danger tab holds the one destructive action. */

const tabSet = new Set<string>(PHONE_TABS);

async function PhoneContent({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const [user, { id }] = await Promise.all([requireUser(), params]);
  // Render the stored state now. GitHub syncs after the response; SSE refreshes the page on a change.
  // after() also runs when notFound() throws, so a codespace deleted on GitHub is still noticed.
  syncPhoneStateLater(user.id);
  const phone = await findPhone(user.id, id);
  if (!phone) notFound();
  return <StoredPhone phone={phone} user={user} search={searchParams} />;
}

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
};

export default function PhonePage(props: Props) {
  return <Suspense fallback={<Loading />}><PhoneContent {...props} /></Suspense>;
}

async function StoredPhone({ phone, user, search }: {
  phone: Phone;
  user: { id: number; login: string; initials: string; avatarUrl: string | null; authKind: "session" | "agent" };
  search: Promise<{ tab?: string }>;
}) {
  const screenReady = !phone.keeping && phone.state === "running" && phone.android_state === "ready";
  const linksPush = linksPushOn(phone.runner_version, runnerEventsUrl(process.env.EMULY_BASE_URL));
  const [{ tab: rawTab }, syncError, events, phones, quality, links, starDue] = await Promise.all([
    search,
    lastSyncError(user.id),
    phoneEvents(user.id, phone.id),
    listPhones(user.id),
    screenReady ? streamQuality(asyncDb(), user.id) : undefined,
    // Speed: the runner's pushed links, so the Links panel needs no runner read through GitHub (1 to 4 s).
    linksPush && phone.state === "running" ? storedLinks(asyncDb(), user.id, phone.id) : null,
    // The GitHub star toast, only while the screen is live. A failed read just skips it.
    screenReady ? starPrompt(asyncDb(), user.id).catch(() => false) : false,
  ]);
  const tab = (rawTab && tabSet.has(rawTab) ? rawTab : "log") as Tab;
  // Only a browser signed in as an agent gets the screen elements. People and their screen readers do not.
  const elements = user.authKind === "agent";
  // Low storage (docs/phone-image-versioning.md). "none" unless EMULY_STORAGE_NOTICE=on and the runner
  // reported fresh, low values. Only for a running phone: a stopped phone's disk cannot change.
  const storageNow = phone.state === "running" ? visibleStorageState(phone, Date.now()) : { kind: "none" as const };
  const storage = storageNow.kind === "none" ? null : storageNow;
  const machine = machineRows(phone.machine, phone.cores);
  const hostRows = storage ? machine.map(([k, v]): [string, string] => k === "Disk" ? [k, `${storage.freeGb} GB free of ${storage.totalGb} GB`] : [k, v]) : machine;
  const status = phoneStatus(phone);
  const androidBooting = phone.state === "running" && phone.android_state === "booting";
  const inProgress = Boolean(phone.keeping) || ["pending", "booting", "stopping"].includes(phone.state);
  // The newest event marks when the current step began.
  const mood = screenReady ? "ready" as const : phone.state === "stopped" && !phone.keeping ? "stopped" as const
    : inProgress || androidBooting ? "starting" as const : null;
  const stepStarted = androidBooting ? phone.android_started_at : events[0]?.at ?? null;
  // When the person (or an agent) clicked Create or Wake: the newest such event.
  const runStarted = events.find(e => /^(create|start) requested\b/.test(e.parts.map(p => p.value).join("")))?.at ?? null;
  return <>
    <KeyboardTools phones={phones.map(item => ({ id: item.id, name: item.name }))} />
    <Topbar breadcrumb={["Phones", phone.name]}>
      <Avatar initials={user.initials} login={user.login} avatarUrl={user.avatarUrl} />
    </Topbar>
    <main className={`${s.detail} ${screenReady ? s.detailLive : ""} ${screenReady && isWide(phone.device_preset) ? s.detailWide : ""}`} id="main-content" tabIndex={-1}>
      {/* Always open: the stream carries agent actions. A sync error only turns the page refresh off. */}
      <PhoneRefresh phoneId={phone.id} version={viewVersion(phones, syncError)} active={phones.some(item => ACTIVE_STATES.has(item.state))} refresh={!syncError || syncError.kind === "other"} />
        <h1 className={s.srOnly}>Phone details</h1>
      {starDue && <StarPrompt key={phone.id} phoneId={phone.id} repoUrl={REPO_URL} />}
      <section className={`${s.stage} ${s.disconnected} ${screenReady ? s.liveStage : ""}`} aria-label="Phone screen">
        {screenReady &&
          <PhoneScreen key={phone.id} id={phone.id} resting={false} aspect={screenAspect(phone.device_preset)} live quality={quality} elements={elements} />}
        {!screenReady && <div className={s.sleepPhone} data-kind={status.kind} data-step={phone.keeping ? "keeping" : phone.state === "running" ? `android-${phone.android_state}` : phone.state} aria-hidden><i />{status.kind === "stopped" && <><span>z</span><span>z</span></>}</div>}
                {!screenReady && <h2>{status.title}</h2>}
        {(androidBooting || inProgress) && <AndroidElapsed key={stepStarted ?? "none"} started={stepStarted} total={runStarted} />}
        {phone.state === "running" && phone.android_state === "failed" && <p>{phone.android_error}</p>}
        {(phone.state !== "running" || Boolean(phone.keeping)) && <>
        <p>{phone.state === "error" ? shortMessage(status.description) : status.description}</p>
        </>}
        {syncError && <SyncNotice error={syncError} />}
        {/* The one action that fits the state, next to the state it fixes. */}
        <div className={screenReady ? s.liveStageFooter : s.stageActions}>
        {phone.state === "running" && phone.android_state === "failed" && <RetryBoot id={phone.id} />}
        {screenReady && <Pill kind={status.kind}>{status.label}</Pill>}
        {phone.codespace_name.startsWith("pending:")
          ? phone.state === "error" && <Link className={`${s.btn} ${s.btnTiny} ${s.btnGhost}`} href={`/app/phones/${encodeURIComponent(phone.id)}?tab=danger`}>Delete this phone</Link>
          : <PhoneMutation id={phone.id} state={phone.keeping ? "keeping" : phone.android_state === "stopping" ? "stopping" : phone.state} prominent={phone.state === "stopped"} />}
        </div>
      </section>
      <div>
        {mood && <AgentTasks id={phone.id} name={phone.name} mood={mood} base={env.baseUrl.replace(/\/$/, "")} />}
        {storage && <StorageNotice state={storage} phoneId={phone.id} />}
        <Tabs active={tab} phoneId={phone.id} />
        <section role="tabpanel" className={s.tabPanel} id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} tabIndex={0}>
        {tab === "danger" ? <DangerPanel phoneName={phone.id} /> : tab === "apps" ? <PhoneApps key={phone.id} id={phone.id} ready={screenReady} push={installPushOn(phone.runner_version, runnerEventsUrl(process.env.EMULY_BASE_URL))} /> :
          <PhoneLog key={phone.id} phoneId={phone.id} rows={events} running={`Current status: ${status.title}`} />}
        </section>
        <HostSpecs rows={[["Screen", devicePreset(phone.device_preset)?.short ?? "Generic"], ["System", phone.play_store === 1 ? "Google Play" : "Full access"], ...hostRows, ["Idle stop", idleLabel(phone.idle_timeout_min)]]} warn={storage ? ["Disk"] : []} />
        <PhoneLinks id={phone.id} running={phone.state === "running"} push={linksPush} stored={links} />
        <p className={s.fineprint}><a href="https://docs.github.com/en/codespaces/setting-your-user-preferences/setting-your-timeout-period-for-github-codespaces" target="_blank" rel="noreferrer">GitHub timeout settings</a></p>
      </div>
    </main>
  </>;
}
