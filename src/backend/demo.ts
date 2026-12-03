// Demo mode: simulated order traffic for hosts that run only the web app
// (e.g. Vercel), where the Kafka workers are not deployed. Enabled with
// DEMO_MODE=true. It writes the same rows the workers would, so the
// dashboard, refunds and dead-letter retries behave as they do locally.
import { createHash, randomUUID } from "node:crypto";
import { database, transaction, type DB } from "./db";

export const demoMode = () => process.env.DEMO_MODE === "true";

// Mirrors the seed rows in migrations/inventory.sql.
export const catalog = [
  { sku: "NF-HB-002", name: "USB-C Docking Hub", price: 7900, stock: 862 },
  { sku: "NF-HP-004", name: "Wireless Headphones", price: 19900, stock: 305 },
  { sku: "NF-KB-001", name: "Mechanical Keyboard", price: 14900, stock: 428 },
  { sku: "NF-MN-003", name: "Studio Monitor", price: 32900, stock: 156 },
];

const customers = [
  "Ada Okafor",
  "Liam Chen",
  "Sofia Rossi",
  "Noah Patel",
  "Amara Mensah",
  "Ethan Brooks",
  "Yuki Tanaka",
  "Chloe Martin",
  "Kwame Asante",
  "Isabella Cruz",
  "Lucas Weber",
  "Zara Ahmed",
  "Mateo Silva",
  "Grace Kim",
  "Tunde Bello",
  "Emma Larsen",
  "Omar Haddad",
  "Mia Novak",
  "Daniel Osei",
  "Priya Nair",
];

const DEMO_HASH = "demo"; // request_hash marker for generated orders
const AVERAGE_GAP_MS = 60_000; // about one order a minute
const BACKFILL_MS = 24 * 3600_000;
const RETAIN_DAYS = 3;
const TICK_MS = 3000;

type Outcome = "fulfilled" | "rejected" | "declined" | "dead" | "refunded";
type Ev = { name: string; service: string; at: number };
type Sim = {
  id: string;
  status: string;
  stage: string;
  updated: number;
  completed: number | null;
  fulfilled: number | null;
  failure: Record<string, unknown> | null;
  events: Ev[];
};

const rand = (min: number, max: number) => min + Math.random() * (max - min);
const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];
// Stable per-order number in [0,1) so every tick agrees on an order's fate.
function hashUnit(id: string) {
  return (
    parseInt(createHash("sha256").update(id).digest("hex").slice(0, 8), 16) /
    0x1_0000_0000
  );
}
function outcomeFor(id: string, demo: boolean, fault: string): Outcome {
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
function advance(o: Sim, outcome: Outcome, now: number) {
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

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();
// Deterministic event ids make re-inserting an already stored event a no-op.
function eventId(orderId: string, e: Ev, index: number) {
  const h = createHash("sha256")
    .update(`${orderId}:${index}:${e.name}`)
    .digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Writes events[from..] for each order in one statement, in timeline order.
async function writeEvents(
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
     SELECT (e->>'event_id')::uuid,(e->>'order_id')::uuid,e->>'name',e->>'service',(e->>'occurred_at')::timestamptz,'{"demo":true}'::jsonb
     FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS r(e,n)
     ORDER BY n
     ON CONFLICT DO NOTHING`,
    [JSON.stringify(rows)],
  );
}

function newOrder(created: number, now: number) {
  const id = randomUUID();
  const lines = [...catalog]
    .sort(() => Math.random() - 0.5)
    .slice(0, Math.random() < 0.75 ? 1 : 2)
    .map((c) => ({
      sku: c.sku,
      quantity: Math.ceil(rand(0, 3)),
      unitPrice: c.price,
    }))
    .sort((a, b) => a.sku.localeCompare(b.sku));
  const customer = pick(customers);
  const sim: Sim = {
    id,
    status: "PROCESSING",
    stage: "CREATED",
    updated: created,
    completed: null,
    fulfilled: null,
    failure: null,
    events: [],
  };
  advance(sim, outcomeFor(id, true, "none"), now);
  return {
    sim,
    row: {
      id,
      idempotency_key: randomUUID(),
      customer,
      email: `${customer.toLowerCase().replace(/[^a-z]+/g, ".")}@example.com`,
      items: lines,
      amount: lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0),
      created_at: iso(created),
    },
  };
}

async function generate(db: DB, now: number) {
  const last = (
    await db.query(
      "SELECT max(created_at) AS t FROM orders WHERE request_hash=$1",
      [DEMO_HASH],
    )
  ).rows[0].t as Date | null;
  let t = Math.max(last ? last.getTime() : 0, now - BACKFILL_MS);
  const batch: ReturnType<typeof newOrder>[] = [];
  for (;;) {
    t += -Math.log(1 - Math.random()) * AVERAGE_GAP_MS;
    if (t > now) break;
    batch.push(newOrder(t, now));
  }
  for (let i = 0; i < batch.length; i += 250) {
    const chunk = batch.slice(i, i + 250);
    await db.query(
      `INSERT INTO orders(id,idempotency_key,request_hash,customer,email,items,amount,currency,status,stage,failure,created_at,updated_at,completed_at,fulfilled_at)
       SELECT id,idempotency_key,$2,customer,email,items,amount,'usd',status,stage,failure,created_at,updated_at,completed_at,fulfilled_at
       FROM jsonb_to_recordset($1::jsonb) AS r(id uuid,idempotency_key uuid,customer text,email text,items jsonb,amount int,status text,stage text,failure jsonb,created_at timestamptz,updated_at timestamptz,completed_at timestamptz,fulfilled_at timestamptz)`,
      [
        JSON.stringify(
          chunk.map(({ row, sim }) => ({
            ...row,
            status: sim.status,
            stage: sim.stage,
            failure: sim.failure,
            updated_at: iso(sim.updated),
            completed_at: iso(sim.completed),
            fulfilled_at: iso(sim.fulfilled),
          })),
        ),
        DEMO_HASH,
      ],
    );
    await writeEvents(
      db,
      chunk.map(({ sim }) => ({ id: sim.id, events: sim.events, from: 0 })),
    );
  }
}

// Moves in-flight orders (generated, visitor-created, retried or refunding) forward.
async function progress(db: DB, now: number) {
  const rows = (
    await db.query(
      `SELECT o.id,o.request_hash,o.fault,o.status,o.stage,o.updated_at,o.completed_at,o.fulfilled_at,o.failure,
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
    advance(sim, outcomeFor(r.id, r.request_hash === DEMO_HASH, r.fault), now);
    if (sim.events.length === before) continue;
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

async function prune(db: DB) {
  const cutoff = `now() - interval '${RETAIN_DAYS} days'`;
  await db.query(
    `DELETE FROM order_events WHERE order_id IN (SELECT id FROM orders WHERE created_at < ${cutoff} AND request_hash=$1)`,
    [DEMO_HASH],
  );
  await db.query(
    `DELETE FROM orders WHERE created_at < ${cutoff} AND request_hash=$1`,
    [DEMO_HASH],
  );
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
      await generate(db, now);
      await progress(db, now);
      if (Math.random() < 0.02) await prune(db);
    }, database());
  } catch (error) {
    console.error(
      "Demo traffic tick failed",
      error instanceof Error ? error.message : error,
    );
  }
}

// Stock levels derived from orders, standing in for the inventory service.
export function demoStock(
  orders: { status: string; items: { sku: string; quantity: number }[] }[],
) {
  return catalog.map((c) => {
    let reserved = 0,
      sold = 0;
    for (const o of orders)
      for (const i of o.items)
        if (i.sku === c.sku) {
          if (
            [
              "PROCESSING",
              "CANCELLING",
              "PAYMENT_PENDING",
              "DEAD_LETTER",
            ].includes(o.status)
          )
            reserved += i.quantity;
          if (o.status === "FULFILLED") sold += i.quantity;
        }
    return {
      sku: c.sku,
      name: c.name,
      price: c.price,
      available: Math.max(0, c.stock - sold - reserved),
      reserved,
      version: 1,
    };
  });
}
