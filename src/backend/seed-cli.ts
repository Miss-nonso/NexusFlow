// Seeds a database with demo inventory and order history for DEMO_MODE
// deployments: `DATABASE_URL=... npm run seed`. Re-running replaces the
// previously seeded orders (visitor orders are kept) and refreshes their
// timestamps so the dashboard's recent-activity charts fill up again.
import { randomUUID } from "node:crypto";
import { closeDatabases, database, transaction } from "./db";
import { migrate } from "./migrate";
import {
  SEED_HASH,
  advance,
  iso,
  outcomeFor,
  pick,
  rand,
  writeEvents,
  type Sim,
} from "./demo";

const DAYS = 3;
const RECENT_GAP_MS = 90_000; // last 24h: about 40 orders an hour
const OLDER_GAP_MS = 300_000; // earlier days: about 12 an hour

const products = [
  { sku: "NF-KB-001", name: "Mechanical Keyboard", price: 14900, stock: 2400 },
  { sku: "NF-HB-002", name: "USB-C Docking Hub", price: 7900, stock: 3000 },
  { sku: "NF-MN-003", name: "Studio Monitor", price: 32900, stock: 1600 },
  { sku: "NF-HP-004", name: "Wireless Headphones", price: 19900, stock: 2200 },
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

function order(created: number, now: number) {
  const id = randomUUID();
  const items = [...products]
    .sort(() => Math.random() - 0.5)
    .slice(0, Math.random() < 0.75 ? 1 : 2)
    .map((p) => ({
      sku: p.sku,
      quantity: Math.ceil(rand(0, 3)),
      unitPrice: p.price,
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
      items,
      amount: items.reduce((s, l) => s + l.quantity * l.unitPrice, 0),
      status: sim.status,
      stage: sim.stage,
      failure: sim.failure,
      created_at: iso(created),
      updated_at: iso(sim.updated),
      completed_at: iso(sim.completed),
      fulfilled_at: iso(sim.fulfilled),
    },
  };
}

try {
  if (!process.env.DATABASE_URL)
    throw new Error("Set DATABASE_URL to the database to seed");
  // Order and inventory tables share one database in demo deployments.
  await migrate("order");
  await migrate("inventory");
  const now = Date.now();
  const orders: ReturnType<typeof order>[] = [];
  for (let t = now - DAYS * 86_400_000; ;) {
    t +=
      -Math.log(1 - Math.random()) *
      (now - t > 86_400_000 ? OLDER_GAP_MS : RECENT_GAP_MS);
    if (t > now) break;
    orders.push(order(t, now));
  }
  await transaction(async (db) => {
    await db.query(
      "DELETE FROM order_events WHERE order_id IN (SELECT id FROM orders WHERE request_hash=$1)",
      [SEED_HASH],
    );
    await db.query("DELETE FROM orders WHERE request_hash=$1", [SEED_HASH]);
    for (let i = 0; i < orders.length; i += 250) {
      const chunk = orders.slice(i, i + 250);
      await db.query(
        `INSERT INTO orders(id,idempotency_key,request_hash,customer,email,items,amount,currency,status,stage,failure,created_at,updated_at,completed_at,fulfilled_at)
         SELECT id,idempotency_key,$2,customer,email,items,amount,'usd',status,stage,failure,created_at,updated_at,completed_at,fulfilled_at
         FROM jsonb_to_recordset($1::jsonb) AS r(id uuid,idempotency_key uuid,customer text,email text,items jsonb,amount int,status text,stage text,failure jsonb,created_at timestamptz,updated_at timestamptz,completed_at timestamptz,fulfilled_at timestamptz)`,
        [JSON.stringify(chunk.map((o) => o.row)), SEED_HASH],
      );
      await writeEvents(
        db,
        chunk.map(({ sim }) => ({ id: sim.id, events: sim.events, from: 0 })),
      );
    }
    // Stock = starting stock minus shipped units; dead-lettered orders hold reservations.
    for (const p of products) {
      let sold = 0,
        reserved = 0;
      for (const { row } of orders)
        for (const l of row.items)
          if (l.sku === p.sku) {
            if (row.status === "FULFILLED") sold += l.quantity;
            if (row.status === "DEAD_LETTER") reserved += l.quantity;
          }
      await db.query(
        `INSERT INTO inventory(sku,name,price,available,reserved) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT(sku) DO UPDATE SET name=$2,price=$3,available=$4,reserved=$5,updated_at=now(),version=inventory.version+1`,
        [
          p.sku,
          p.name,
          p.price,
          Math.max(0, p.stock - sold - reserved),
          reserved,
        ],
      );
    }
  }, database());
  const counts = orders.reduce<Record<string, number>>((acc, o) => {
    acc[o.row.status] = (acc[o.row.status] || 0) + 1;
    return acc;
  }, {});
  console.log(`Seeded ${orders.length} orders over ${DAYS} days`, counts);
} finally {
  await closeDatabases();
}
