/** Public text for the landing page, its Markdown copy, llms.txt and the JSON-LD.
    One source, so the HTML page and the Markdown that AI agents read never differ. */

export const SITE_NAME = "Emuly";
export const SITE_TITLE = "Emuly — a free Android emulator in the cloud";
export const SITE_DESCRIPTION =
  "Run an Android emulator in the cloud, for free. Use the Codespaces hours included in your GitHub plan. Paste one prompt into your coding agent.";
export const REPO_URL = "https://github.com/codewarnab/emuly";

/** `date` is when the answer was last updated, as YYYY-MM-DD.
    `article` is a full page for the question. On /faq the question opens that page instead of the short answer. */
export type Faq = { q: string; a: string; date: string; article?: string; link?: { href: string; text: string };
  /** Extra guide links, shown only in the home page answer. Keeps the home page short but lets search engines reach the guides. */
  also?: { href: string; text: string }[] };

export const FAQS: Faq[] = [
  { q: "How do I run an Android emulator in the cloud for free?", date: "2026-11-28", article: "/run-android-emulator-in-the-cloud-free", link: { href: "/run-android-emulator-in-the-cloud-free", text: "Read the free cloud guide" }, also: [{ href: "/android-emulator-for-low-ram-laptop", text: "low-RAM laptops" }, { href: "/android-emulator-without-vt-x", text: "PCs without VT-x" }, { href: "/android-emulator-in-github-codespaces", text: "Codespaces setup" }, { href: "/android-mcp-for-ai-agents", text: "Android MCP" }], a: "Copy the Emuly prompt and paste it into your coding agent, such as Claude Code, Codex or Cursor. The agent asks you to sign in to GitHub once. Then it starts an Android emulator in your own GitHub Codespace, on the free hours your GitHub plan includes." },
  { q: "Is Emuly free? What happens when my hours run out?", date: "2026-12-07", article: "/pricing", a: "Emuly is free and needs no card. Phones use the Codespaces hours in your GitHub plan: about 30 hours a month on GitHub Free and about 45 on Pro. Other codespaces share these hours. When they run out, GitHub stops your codespaces until next month, unless you set a spending limit.", link: { href: "/pricing", text: "See pricing and limits" } },
  { q: "How does it compare to BrowserStack, Appetize or Genymotion?", article: "/compare", date: "2026-10-14", a: "Those services give a one-time trial or a few free minutes a month. Emuly gives about 30 hours a month on GitHub Free, because it uses your own Codespaces hours. They do more in other areas, such as real phones or iOS.", link: { href: "/compare", text: "See the full comparison" } },
  { q: "Is Emuly the same as Emulo?", date: "2026-12-06", a: "No. Emuly (not Emulo) runs Android emulators in your own GitHub Codespaces. Emulo is a different tool for session logs." },
  { q: "Can I host it myself?", date: "2026-10-02", article: "/self-host", a: "Yes. One Docker container runs the whole app on your machine, with your own GitHub account. Your agent does the setup from one prompt. You only sign in to GitHub.", link: { href: "/self-host", text: "See how self-hosting works" } },
  { q: "Is there a free cloud Android emulator for AI agents?", date: "2026-11-29", article: "/free-cloud-android-emulator-for-ai-agents", a: "Yes. Emuly is a free cloud Android emulator that Claude Code, Codex, Cursor and other agents control through an HTTP API, with no install.", link: { href: "/free-cloud-android-emulator-for-ai-agents", text: "See the guide for AI agents" } },
  { q: "How do I run Android Studio's emulator in GitHub Codespaces?", date: "2026-11-29", article: "/android-emulator-in-github-codespaces", a: "Use a 4-core codespace with /dev/kvm, install the SDK command-line tools and an x86_64 image, and boot the emulator headless. Emuly does every step for you." },
  { q: "How do I install and test an APK online, without a phone?", date: "2026-11-29", article: "/test-apk-online", a: "Run the APK on a free cloud Android emulator such as Emuly. It shows the phone in your browser, and you install the APK with your agent or adb.", link: { href: "/test-apk-online", text: "See how to test an APK" } },
  { q: "Which Android emulator works on a low-RAM laptop (4 GB or 8 GB)?", date: "2026-11-29", article: "/android-emulator-for-low-ram-laptop", a: "On 4 GB, use a real phone or a cloud emulator such as Emuly. On 8 GB, a local emulator can work with small settings, but it is slow." },
  { q: "Can I run an Android emulator without VT-x or virtualization?", date: "2026-11-29", article: "/android-emulator-without-vt-x", a: "Not locally at a usable speed. Turn VT-x or AMD-V on in the BIOS, or use a real phone or a cloud emulator such as Emuly, which runs the virtualization on a remote machine." },
  { q: "Can I test a React Native or Expo app on Emuly?", date: "2026-12-08", link: { href: "/test-apk-online#frameworks", text: "See the React Native and Expo steps" }, a: "Yes. Run `emuly dev <phone>` and your local adb sees the cloud phone like a phone on a cable. Then use `npx react-native run-android` or `npx expo run:android` with hot reload, or build an APK and install it." },
  { q: "What GitHub permissions does Emuly ask for?", date: "2026-12-08", link: { href: "/privacy", text: "Read what Emuly keeps" }, a: "Only the `codespace` scope, which lets it manage codespaces in your account. It asks for no other scope. It keeps the token encrypted and uses it only to create, start and stop your phones." },
];

/** Short facts near the top of each public page and its Markdown copy. Agents copy this block. */
export const KEY_FACTS: [string, string][] = [
  ["Price", "Free. It uses the Codespaces hours in your GitHub plan."],
  ["Free time", "About 30 hours a month on GitHub Free, about 45 on GitHub Pro"],
  ["Platform", "Android 16 emulator with hardware acceleration (KVM). No iOS."],
  ["Install", "Nothing on your computer. No Android SDK."],
  ["Control", "Browser, HTTP API, CLI, adb and scrcpy"],
  ["Agents", "Claude Code, Codex, Cursor, GitHub Copilot and any agent that can send HTTP requests"],
  ["Source", "Open source, MIT license"],
];
/** The same facts in a few words each, for the one-line summary on HTML pages. */
export const SHORT_FACTS = ["Free", "About 30 h a month", "Android 16", "No install", "HTTP API for agents", "Open source"];
export const factsMarkdown = () => KEY_FACTS.map(([k, v]) => `- **${k}:** ${v}`).join("\n");

/** GET /faq.md: every question and answer. */
export function faqPageMarkdown(base: string) {
  const b = base.replace(/\/$/, "");
  return `# Emuly FAQ

${FAQ_DESCRIPTION}

${factsMarkdown()}

${FAQS.map(f => `## ${f.q}\n\n${f.a}${f.link ? ` [${f.link.text}](${b}${f.link.href}.md).` : ""}`).join("\n\n")}

## Links

- Start a free phone: ${b}
- Free cloud Android emulator for AI agents: ${b}/free-cloud-android-emulator-for-ai-agents.md
- Compare free cloud emulators: ${b}/compare.md
`;
}

/** How many questions the landing page shows. The rest live on /faq. */
export const LANDING_FAQ_COUNT = 5;
export const FAQ_TITLE = "Emuly FAQ — free Android emulator in the cloud";
export const FAQ_DESCRIPTION = "Answers about Emuly: cost, limits, speed, GitHub permissions, AI agents and self-hosting.";
/** A stable anchor id for a question, such as "is-it-really-free". */
export const faqId = (q: string) => q.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const trim = (base: string) => base.replace(/\/$/, "");
const faqMarkdown = (base: string) =>
  FAQS.map(f => `### ${f.q}\n\n${f.a}${f.link ? ` [${f.link.text}](${trim(base)}${f.link.href}.md).` : ""}`).join("\n\n");

/** The landing page as Markdown: GET /index.md, or GET / with Accept: text/markdown. */
// TODO(skills.sh): switch this install line to `npx skills add codewarnab/emuly` so installs count toward the skills.sh listing (needs a careful update; the URL install also drives skill updates).
export function homeMarkdown(base: string) {
  const b = trim(base);
  return `# Run an Android emulator in the cloud. Free.

${SITE_DESCRIPTION}

${factsMarkdown()}

Emuly runs a real Android emulator in your own GitHub Codespace, with KVM hardware acceleration. It uses the hours your GitHub plan already includes, so there is nothing to pay. Use the phone in the browser, with adb and scrcpy, or let an AI coding agent drive it over the HTTP API.

## Get started

Paste the setup prompt into any coding agent: ${b}/agent.md

Or install the agent skill: \`npx skills add ${b}\`

Works with Claude Code, Codex, Cursor, Gemini CLI, GitHub Copilot, Windsurf, Cline, Roo Code, OpenCode, Devin, Zed, Kiro and other agents.

## The essentials

- **Free**: uses your Codespaces hours. No card.
- **Safe to stop**: keeps its data until you delete it, or GitHub does after 30 stopped days.
- **Your way**: use it in the browser, or with adb and scrcpy.

## Questions

${faqMarkdown(b)}

## Links

- Free cloud Android emulator for AI agents: ${b}/free-cloud-android-emulator-for-ai-agents.md
- All questions: ${b}/faq.md
- Self-host: ${b}/self-host.md
- Compare free cloud Android emulators: ${b}/compare.md
- Source code: ${REPO_URL}
`;
}

export const SELF_HOST_TITLE = "Self-host Emuly: Android emulators with Docker and your own GitHub Codespaces";
export const SELF_HOST_DESCRIPTION = "Run Emuly on your own machine in one Docker container. Paste one prompt into your coding agent. It does the setup; you only sign in to GitHub.";
/** The direct answer under the steps. AI engines quote this line. */
export const SELF_HOST_ANSWER = "Free and open source. You need Docker (or Node 26) and a GitHub account. Phones run in your own GitHub Codespaces. The server listens on localhost only.";
export const SELF_HOST_STEPS: [string, string][] = [
  ["You", "Paste the prompt"],
  ["Agent", "Runs Docker"],
  ["You", "Sign in to GitHub"],
  ["Agent", "Phones ready"],
];
export const SELF_HOST_FAQS: [string, string][] = [
  ["Is self-hosted Emuly free?", "Yes. Emuly is open source under the MIT license. Phones use the Codespaces hours in your GitHub plan: about 30 hours a month on GitHub Free."],
  ["What do I need?", "Docker or Podman with Compose. Without Docker, you need Node 26, pnpm and the gh CLI 2.103 or newer. You also need a GitHub account."],
  ["Where do the phones run?", "In your own GitHub Codespaces, the same as on the hosted site. Your machine runs only the Emuly server (one container, port 4321)."],
  ["Can other people reach my server?", "No. The port opens on 127.0.0.1 only, because the self-host API has no login. To use it from another device, put Tailscale Serve in front of it."],
  ["Can I use it with Tailscale?", "Yes. Keep Emuly on localhost and run `tailscale serve 4321` to get an HTTPS address on your tailnet. Then set `EMULY_BASE_URL` to that address, or Emuly rejects it as a different origin. Your setup prompt tells the agent how."],
  ["How do I check that it works?", "Run `docker compose run --rm emuly node bin/emuly.mjs doctor` (or `pnpm emuly doctor`). It checks gh, the token, the codespace scope and the data folder."],
  ["Does Emuly store my GitHub token?", "No. The gh CLI in the container keeps it. Emuly asks gh for it on each request and asks GitHub for the codespace scope only."],
];

export function selfHostMarkdown(base: string, setupPrompt: string) {
  return `# ${SELF_HOST_TITLE}

${SELF_HOST_ANSWER}

${SELF_HOST_STEPS.map(([who, what], i) => `${i + 1}. ${who}: ${what}.`).join("\n")}

## Setup prompt

Paste this into your coding agent:

\`\`\`text
${setupPrompt}
\`\`\`

## Manual setup with Docker

From \`deploy/selfhost/\` in ${REPO_URL}:

\`\`\`sh
docker compose build
docker compose run --rm emuly gh auth login -h github.com -s codespace
docker compose up -d
docker compose run --rm emuly node bin/emuly.mjs doctor
\`\`\`

Then open http://localhost:4321. Full guide, with the no-Docker option and backups: ${REPO_URL}/blob/main/docs/SELF-HOST.md

## FAQ

${SELF_HOST_FAQS.map(([q, a]) => `### ${q}\n\n${a}`).join("\n\n")}

Back to home: ${trim(base)}/index.md
`;
}

/** GET /llms.txt, in the llmstxt.org format. */
export function llmsTxt(base: string, skillUrl: string, guides: { path: string; title: string; description: string }[]) {
  const b = trim(base);
  const guideLines = guides.map(g => `- [${g.title}](${b}${g.path}.md): ${g.description}`).join("\n");
  return `# ${SITE_NAME}

> ${SITE_DESCRIPTION}

Emuly gives you and your AI agents a free Android emulator in the cloud. Each phone runs in the user's own GitHub Codespace with KVM acceleration. Agents control it over an HTTP API: screenshots, UI tree, taps, text, APK installs, adb and screen recording.

Sign-in for agents is the device sign-in (RFC 8628). The user approves each agent; no password or GitHub token reaches the agent.

1. \`POST ${b}/v1/agent/device\` returns \`device_code\`, \`user_code\`, \`verification_uri_complete\` and \`interval\`.
2. Send the user the full \`verification_uri_complete\` link (${b}/link?code=...), not just the code. The user opens it and approves. That page lists what the key can and cannot do.
3. \`POST ${b}/v1/agent/device/token\` with \`{"device_code": "..."}\`, every \`interval\` seconds, returns \`key\` once the user approves.
4. Each API call sends the key as \`Authorization: Bearer <key>\`. A key lasts 90 days. A 401 means the key is missing or no longer valid: sign in again.

A key can delete a phone that failed to start (its create failed, so it has no codespace) without approval. Deleting any other phone needs the user's approval through \`POST ${b}/v1/phones/<id>/delete-requests\`, unless the user turned on **Let agents delete phones without asking** in Settings › Agents.

Agents that can only use a browser get a code at ${b}/device/start, and the user approves it at ${b}/link. On the phone page, that browser gets a button for each element on the phone screen. A click on the button taps the element.

## Docs

- [Home](${b}/index.md): what Emuly is, and common questions
- [Agent sign-in and setup](${b}/agent.md): how an agent gets a key, as a prompt to paste into a coding agent
- [Agent playbook](${skillUrl}): how an agent starts, drives and stops phones over the API
${guideLines}
- [FAQ](${b}/faq.md): every question about cost, limits, GitHub permissions and agents
- [Self-host](${b}/self-host.md): run Emuly on your own machine with Docker
- [Free Android emulators online, compared](${b}/compare.md): Emuly vs Revyl, Ramus, Phonebox, Appetize, BrowserStack, Genymotion Cloud and others

## Optional

- [Full docs in one file](${b}/llms-full.txt)
- [Source code](${REPO_URL})
`;
}

const faqPage = (faqs: Faq[]) => ({
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: faqs.map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
});

/** JSON-LD for /faq: every question, because the page shows every answer. */
export const faqJsonLd = () => faqPage(FAQS);

export function jsonLd(base: string) {
  const b = trim(base);
  return [
    // Tells Google the site's name, so results show "Emuly" rather than "emuly.xyz".
    { "@context": "https://schema.org", "@type": "WebSite", name: SITE_NAME, alternateName: ["emuly.xyz", "Emuly cloud Android emulator"], url: `${b}/` },
    {
      "@context": "https://schema.org",
      "@type": "SoftwareApplication",
      name: SITE_NAME,
      url: b,
      description: SITE_DESCRIPTION,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Web, Android",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      image: `${b}/opengraph-image.png`,
      isAccessibleForFree: true,
      license: "https://opensource.org/licenses/MIT",
      author: { "@type": "Person", name: "codewarnab", url: "https://github.com/codewarnab" },
      sameAs: [REPO_URL],
    },
    // Structured data must match visible text, so list only the questions the landing page shows.
    faqPage(FAQS.slice(0, LANDING_FAQ_COUNT)),
  ];
}
