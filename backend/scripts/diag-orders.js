import "dotenv/config";
import { executeQuery } from "../utils/db.js";

// 1. All data-purchase-like txs since Oct 1, grouped by status + manual flag
const rows = await executeQuery(
  `SELECT status,
          COUNT(*) AS n,
          COUNT(*) FILTER (WHERE metadata->>'needs_manual_fulfil' = 'true'
                            OR metadata->>'delivery_failed' = 'true'
                            OR metadata->>'needs_manual_check' = 'true'
                            OR metadata->>'provider_mode' = 'no_provider_id') AS manual_n,
          MIN(created_at) AS first_at, MAX(created_at) AS last_at
   FROM transactions
   WHERE type IN ('data_purchase','guest_data_purchase','momo_purchase')
     AND created_at >= '2026-10-01'
   GROUP BY status ORDER BY status`
);
console.log("=== status groups since Oct 1 ===");
for (const r of rows) console.log(r);

// 2. Full metadata of recent failed-delivery txs
const manual = await executeQuery(
  `SELECT id, reference, type, status, amount, created_at, user_id,
          metadata->>'phone_number' AS phone,
          metadata->>'data_plan_id' AS plan_id,
          metadata->>'provider_plan_id' AS prov_plan,
          metadata->>'provider' AS prov,
          metadata->>'provider_reference' AS prov_ref,
          metadata->>'provider_error' AS prov_err,
          metadata->>'delivery_error' AS del_err,
          metadata->>'reason' AS reason,
          metadata->>'needs_manual_fulfil' AS needs_manual,
          metadata->>'delivery_attempted' AS attempted
   FROM transactions
   WHERE type IN ('data_purchase','guest_data_purchase','momo_purchase')
     AND created_at >= '2026-11-01'
     AND (metadata->>'needs_manual_fulfil' = 'true'
          OR metadata->>'delivery_failed' = 'true'
          OR metadata->>'needs_manual_check' = 'true'
          OR metadata->>'provider_mode' = 'no_provider_id'
          OR status IN ('pending','processing'))
   ORDER BY created_at ASC
   LIMIT 200`
);
console.log(`\n=== ${manual.length} manual/pending txs since Nov 1 ===`);
for (const t of manual) console.log(t);

// 3. Plans referenced by those txs that lack provider_plan_id
const planIds = [...new Set(manual.map(t => t.plan_id).filter(Boolean).map(Number))];
if (planIds.length) {
  const plans = await executeQuery(
    `SELECT id, network, plan_name, data_volume, price, provider_plan_id, is_active
     FROM data_plans WHERE id = ANY($1)`, [planIds]
  );
  console.log("\n=== plans referenced ===");
  for (const p of plans) console.log(p);
}
process.exit(0);
