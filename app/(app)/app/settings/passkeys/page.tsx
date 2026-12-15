import { notFound } from "next/navigation";
import { settingsUser } from "../../../../../lib/auth/auth";
import { asyncDb } from "../../../../../lib/data/async-db";
import { env } from "../../../../../lib/env";
import { SELF_HOST } from "../../../../../lib/selfhost";
import { listPasskeys, passkeyRelyingParty } from "../../../../../lib/auth/passkeys.ts";
import { PasskeySettings } from "@/components/settings/passkey-settings";

export default async function PasskeysPage() {
  if (!passkeyRelyingParty(env.baseUrl, SELF_HOST)) notFound();
  const user = await settingsUser();
  if (!user) return null;
  return <PasskeySettings passkeys={await listPasskeys(asyncDb(), user.id)} />;
}
