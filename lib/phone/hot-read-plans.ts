import type { Client, InStatement, Transaction } from "@libsql/client";
import { dashboardEventReader } from "./dashboard-events.ts";
import { applyInstallEvent } from "./install-events.ts";
import { applyLinksEvent } from "./links-events.ts";

/**
 * The stream reads run every 1.5 s for each open tab, and each runner push reads before it writes.
 * A dropped or unused index makes these reads scan a table that grows with every user.
 * `hotReadPlanFaults` runs the real code, records each SELECT it sends, and checks the plan the
 * database picks for it. pnpm test runs it on SQLite; pnpm verify:push runs it on libSQL.
 */

/** A plan step that scans one of these tables (or its alias in the reads) is a fault. They grow without a bound. */
const LARGE = /^SCAN (events|phone_app_installs|e|i)\b/;

export type PlanTarget = { sessionId: string; userId: number; phoneId: string; codespace: string };

/** Returns one message for each bad plan. Empty: every read uses an index. Writes test rows for the target phone. */
export async function hotReadPlanFaults(database: Client, target: PlanTarget): Promise<string[]> {
  const seen: InStatement[] = [];
  await runHotReads(recording(database, seen), target);
  const reads = seen.filter(statement => /^\s*SELECT/i.test(sqlOf(statement)));
  const faults: string[] = [];
  for (const table of ["phone_app_installs", "events"]) {
    if (!reads.some(statement => new RegExp(`FROM ${table}\\b`).test(sqlOf(statement)))) faults.push(`no read of ${table} ran`);
  }
  for (const statement of reads) {
    const plan = (await database.execute({ sql: `EXPLAIN QUERY PLAN ${sqlOf(statement)}`,
      args: typeof statement === "string" ? [] : statement.args ?? [] })).rows.map(row => String(row.detail));
    const where = `${sqlOf(statement).replace(/\s+/g, " ").trim()} => ${plan.join(" / ")}`;
    if (plan.some(step => LARGE.test(step))) faults.push(`scan: ${where}`);
    // The older events_user index is still a SEARCH, but it reads every event row of the user.
    if (/(FROM|JOIN) events\b/.test(sqlOf(statement)) && !plan.some(step => step.includes("events_user_phone_id"))) {
      faults.push(`not events_user_phone_id: ${where}`);
    }
  }
  return faults;
}

/** The stream ticks of a phone page, one install push and one links push, as in production. */
async function runHotReads(database: Client, { sessionId, userId, phoneId, codespace }: PlanTarget) {
  const read = dashboardEventReader(database, { id: sessionId, userId },
    { phoneId, readDisplay: async () => null });
  await read(); // The first read seeds the cursors.
  await database.execute({ sql: "INSERT INTO events (user_id, phone_id, ts, kind, message) VALUES (?, ?, ?, 'adb', 'adb shell')",
    args: [userId, phoneId, new Date().toISOString()] });
  await read(); // The next read takes the action and Log batches.
  const operation = { id: `plan-${Date.now()}`, source: "url" as const, filename: "plan.example.com", stage: "downloading" as const,
    bytesReceived: 1, totalBytes: 2, canCancel: true, createdAt: new Date().toISOString() };
  await applyInstallEvent(database, codespace, { seq: 1, operation }, Date.now());
  await applyLinksEvent(database, codespace, { seq: Date.now(), summary: { links: [],
    egress: { mode: "direct", lock: false, laptop_connected: null } } } as never, Date.now());
  await read(); // The pushes raised install_version, so this read takes installs and links.
}

const sqlOf = (statement: InStatement) => typeof statement === "string" ? statement : statement.sql;

/** The same client. Each statement of execute, and of each transaction, is also kept in `seen`. */
function recording(client: Client, seen: InStatement[]): Client {
  const execute = (target: Client | Transaction) => (statement: InStatement) => { seen.push(statement); return target.execute(statement); };
  const bound = (target: object, property: string | symbol) => {
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  };
  return new Proxy(client, { get(target, property) {
    if (property === "execute") return execute(target);
    if (property === "transaction") return async (mode?: "write" | "read" | "deferred") => {
      const tx = await target.transaction(mode);
      return new Proxy(tx, { get: (inner, name) => name === "execute" ? execute(inner) : bound(inner, name) });
    };
    return bound(target, property);
  } });
}
