// Demo mode for hosts that run only the web app (e.g. Vercel), where the
// Kafka workers are not deployed. Enabled with DEMO_MODE=true. All data
// lives in the database (seeded by `npm run seed`); this module only moves
// in-flight orders forward, writing the same rows the workers would.
import { createHash, randomUUID } from "node:crypto";
import { database, transaction, type DB } from "./db";

export const demoMode = () => process.env.DEMO_MODE === "true";

// request_hash marker for orders written by `npm run seed`.
export const SEED_HASH = "seed";
const TICK_MS = 3000;

export type Outcome =
  "fulfilled" | "rejected" | "declined" | "dead" | "refunded";
export type Ev = { name: string; service: string; at: number };
export type Sim = {
  id: string;
  status: string;
  stage: string;
  updated: number;
  completed: number | null;
  fulfilled: number | null;
  failure: Record<string, unknown> | null;
  events: Ev[];
};

export const rand = (min: number, max: number) =>
  min + Math.random() * (max - min);
export const pick = <T>(list: T[]) =>
  list[Math.floor(Math.random() * list.length)];
// Stable per-order number in [0,1) so every tick agrees on an order's fate.
function hashUnit(id: string) {
  return (
    parseInt(createHash("sha256").update(id).digest("hex").slice(0, 8), 16) /
    0x1_0000_0000
  );
}
export function outcomeFor(id: string, demo: boolean, fault: string): Outcome {
  const u = hashUnit(id);
  if (fault === "payment") return u < 1 / 3 ? "declined" : "fulfilled";
  if (fault === "fulfillment") return "dead";
  if (!demo) return "fulfilled";
  if (u < 0.05) return "rejected";
  if (u < 0.11) return "declined";
  if (u < 0.14) return "dead";
  if (u < 0.18) return "refunded";
  return "fulfilled";
}

// Advances one order through the saga until the next step lies in the future.
export function advance(o: Sim, outcome: Outcome, now: number) {
  for (;;) {
    const at = o.updated + rand(400, 1600);
    if (at > now) return;
    const step = (
      name: string,
      service: string,
      status: string,
      stage: string,
      terminal = false,
    ) => {
      o.events.push({ name, service, at });
      o.status = status;
      o.stage = stage;
      o.updated = at;
      o.completed = terminal ? at : null;
      if (stage === "FULFILLED") o.fulfilled = at;
    };
    const retried = o.events.some((e) => e.name === "WorkflowFailed");
    if (o.status === "REFUNDING")
      step("PaymentRefunded", "payment", "REFUNDED", "REFUNDED", true);
    else if (o.stage === "CREATED")
      step("OrderCreated", "order", "PROCESSING", "RESERVING");
    else if (o.stage === "RESERVING")
      outcome === "rejected"
        ? step("InventoryRejected", "inventory", "CANCELLED", "REJECTED", true)
        : step("InventoryReserved", "inventory", "PROCESSING", "PAYING");
    else if (o.stage === "PAYING")
      outcome === "declined"
        ? step("PaymentFailed", "payment", "CANCELLING", "RELEASING")
        : step("PaymentCaptured", "payment", "PROCESSING", "FULFILLING");
    else if (o.stage === "RELEASING")
      step("InventoryReleased", "inventory", "CANCELLED", "COMPENSATED", true);
    else if (o.stage === "FULFILLING") {
      if (outcome === "dead" && !retried) {
        o.events.push({ name: "WorkflowFailed", service: "fulfillment", at });
        o.status = "DEAD_LETTER";
        o.updated = at;
        o.failure = {
          service: "fulfillment",
          jobId: randomUUID(),
          error: "Carrier API timed out after 5 attempts",
          resumeStatus: "PROCESSING",
        };
        return;
      }
      step("ShipmentDispatched", "fulfillment", "PROCESSING", "COMMITTING");
    } else if (o.stage === "COMMITTING")
      step("InventoryCommitted", "inventory", "FULFILLED", "FULFILLED", true);
    else if (
      o.stage === "FULFILLED" &&
      outcome === "refunded" &&
      !o.events.some((e) => e.name === "PaymentRefunded")
    )
      step("PaymentRefunded", "payment", "REFUNDED", "REFUNDED", true);
    else return;
  }
}

export const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();
// Deterministic event ids make re-inserting an already stored event a no-op.
function eventId(orderId: string, e: Ev, index: number) {
  const h = createHash("sha256")
    .update(`${orderId}:${index}:${e.name}`)
    .digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Writes events[from..] for each order in one statement, in timeline order.
export async function writeEvents(
  db: DB,
  orders: { id: string; events: Ev[]; from: number }[],
) {
  const rows = orders.flatMap(({ id, events, from }) =>
    events.slice(from).map((e, i) => ({
      event_id: eventId(id, e, from + i),
      order_id: id,
      name: e.name,
      service: e.service,
      occurred_at: iso(e.at),
    })),
  );
  if (!rows.length) return;
  await db.query(
    `INSERT INTO order_events(event_id,order_id,name,service,occurred_at,payload)
     SELECT (e->>'event_id')::uuid,(e->>'order_id')::uuid,e->>'name',e->>'service',(e->>'occurred_at')::timestamptz,'{"simulated":true}'::jsonb
     FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS r(e,n)
     ORDER BY n
     ON CONFLICT DO NOTHING`,
    [JSON.stringify(rows)],
  );
}

// Moves in-flight orders (generated, visitor-created, retried or refunding) forward.
async function progress(db: DB, now: number) {
  const rows = (
    await db.query(
      `SELECT o.id,o.request_hash,o.fault,o.items,o.status,o.stage,o.updated_at,o.completed_at,o.fulfilled_at,o.failure,
        coalesce((SELECT jsonb_agg(jsonb_build_object('name',name,'service',service,'at',extract(epoch from occurred_at)*1000) ORDER BY sequence) FROM order_events WHERE order_id=o.id),'[]') AS events
       FROM orders o WHERE status IN ('PROCESSING','CANCELLING','REFUNDING') ORDER BY updated_at LIMIT 100`,
    )
  ).rows;
  for (const r of rows) {
    const sim: Sim = {
      id: r.id,
      status: r.status,
      stage: r.stage,
      updated: new Date(r.updated_at).getTime(),
      completed: r.completed_at ? new Date(r.completed_at).getTime() : null,
      fulfilled: r.fulfilled_at ? new Date(r.fulfilled_at).getTime() : null,
      failure: r.failure,
      events: r.events,
    };
    const before = sim.events.length;
    advance(sim, outcomeFor(r.id, r.request_hash === SEED_HASH, r.fault), now);
    if (sim.events.length === before) continue;
    // Mirror the inventory worker: shipped units leave stock.
    if (sim.stage === "FULFILLED" && r.stage !== "FULFILLED")
      await db.query(
        `UPDATE inventory i SET available=greatest(0,i.available-l.quantity),updated_at=now(),version=i.version+1
         FROM jsonb_to_recordset($1::jsonb) AS l(sku text,quantity int) WHERE i.sku=l.sku`,
        [JSON.stringify(r.items)],
      );
    await writeEvents(db, [{ id: sim.id, events: sim.events, from: before }]);
    await db.query(
      "UPDATE orders SET status=$2,stage=$3,failure=$4,updated_at=$5,completed_at=$6,fulfilled_at=$7,version=version+1 WHERE id=$1",
      [
        sim.id,
        sim.status,
        sim.stage,
        sim.failure && JSON.stringify(sim.failure),
        iso(sim.updated),
        iso(sim.completed),
        iso(sim.fulfilled),
      ],
    );
  }
}

let lastTick = 0;
export async function demoTick() {
  if (!demoMode() || Date.now() - lastTick < TICK_MS) return;
  lastTick = Date.now();
  try {
    await transaction(async (db) => {
      // One serverless instance at a time; others skip this tick.
      const locked = (
        await db.query("SELECT pg_try_advisory_xact_lock(7913002) AS ok")
      ).rows[0].ok;
      if (!locked) return;
      const now = Date.now();
      await progress(db, now);
    }, database());
  } catch (error) {
    console.error(
      "Demo traffic tick failed",
      error instanceof Error ? error.message : error,
    );
  }
}

// Stock comes from the inventory table that `npm run seed` creates in the
// same database, standing in for the inventory service.
export async function demoStock() {
  return (
    await database().query(
      "SELECT sku,name,price,available,reserved,version FROM inventory ORDER BY sku",
    )
  ).rows as {
    sku: string;
    name: string;
    price: number;
    available: number;
    reserved: number;
    version: number;
  }[];
}
