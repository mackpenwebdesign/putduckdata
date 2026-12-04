#!/usr/bin/env node
/**
 * Resend Manual Orders to 5stardata
 *
 * Finds paid orders that never reached the provider
 * (needs_manual_fulfil / delivery_failed / no provider_reference)
 * and places them via POST /api/v1/buy.
 *
 * Usage:
 *   node --env-file=../.env scripts/resend-manual-orders.js --dry-run
 *   node --env-file=../.env scripts/resend-manual-orders.js
 *   node --env-file=../.env scripts/resend-manual-orders.js --since=2026-11-26
 */

import axios from "axios";
import { executeQuery } from "../utils/db.js";
import { buyData } from "../utils/fivestardata.js";

const DRY_RUN = process.argv.includes("--dry-run");
const sinceArg = process.argv.find((a) => a.startsWith("--since="));
const SINCE = sinceArg ? sinceArg.split("=")[1] : "2026-10-01";
const BUY_DELAY_MS = 13_000; // stay under 5 buys/min provider rate limit

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const parseMeta = (raw) => {
  try {
    return typeof raw === "string" ? JSON.parse(raw) : raw || {};
  } catch {
    return {};
  }
};

async function verifyPaystack(reference, expectedAmount) {
  try {
    const res = await axios.get(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` },
        timeout: 15000,
      }
    );
    const d = res.data?.data;
    if (!d || d.status !== "success") return { ok: false, reason: d?.status || "not_success" };
    const paid = Math.round(d.amount); // pesewas
    const expected = Math.round(parseFloat(expectedAmount) * 100);
    if (paid < expected) return { ok: false, reason: "amount_mismatch" };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `paystack_error:${err.message}` };
  }
}

async function main() {
  const orders = await executeQuery(
    `SELECT id, reference, type, status, amount, user_id, recipient_phone, metadata, created_at
     FROM transactions
     WHERE type IN ('data_purchase', 'guest_data_purchase')
       AND status IN ('pending', 'processing', 'success')
       AND created_at >= $1
       AND (metadata->>'needs_manual_fulfil' = 'true'
            OR metadata->>'delivery_failed' = 'true'
            OR metadata->>'provider_mode' = 'no_provider_id'
            OR metadata->>'provider_reference' IS NULL)
     ORDER BY created_at ASC
     LIMIT 200`,
    [SINCE]
  );

  console.log(`Found ${orders.length} candidate orders since ${SINCE}${DRY_RUN ? " (DRY RUN)" : ""}\n`);

  let placed = 0, failed = 0, skipped = 0;

  for (const tx of orders) {
    const meta = parseMeta(tx.metadata);

    if (meta.provider_reference) {
      console.log(`SKIP ${tx.reference} — already has provider_reference ${meta.provider_reference}`);
      skipped++;
      continue;
    }

    const phone = meta.phone_number || meta.recipient_phone || tx.recipient_phone;
    let providerPlanId = meta.provider_plan_id;
    const dataPlanId = meta.data_plan_id;

    if (!providerPlanId && dataPlanId) {
      const rows = await executeQuery(
        "SELECT provider_plan_id FROM data_plans WHERE id = $1",
        [dataPlanId]
      );
      providerPlanId = rows[0]?.provider_plan_id;
    }

    if (!phone || !providerPlanId) {
      console.log(`SKIP ${tx.reference} — missing ${!phone ? "phone" : ""}${!phone && !providerPlanId ? " and " : ""}${!providerPlanId ? "provider_plan_id" : ""}`);
      skipped++;
      continue;
    }

    // Safety: guest/external payments must still be confirmed at Paystack.
    // Orders already marked 'success' were verified at purchase time — trust the DB.
    if (tx.type !== "data_purchase" && tx.status !== "success") {
      const pv = await verifyPaystack(tx.reference, tx.amount);
      if (!pv.ok) {
        console.log(`SKIP ${tx.reference} — paystack: ${pv.reason}`);
        skipped++;
        continue;
      }
    }

    console.log(`PLACE ${tx.reference} | ${tx.type} | GH${tx.amount} | ${phone} | provider_plan_id=${providerPlanId}`);
    if (DRY_RUN) {
      placed++;
      continue;
    }

    try {
      const result = await buyData(phone, providerPlanId);
      const provStatus = result.status || "unknown";
      const provRef = result.reference || null;

      if (result.success && provStatus !== "failed") {
        const newTxStatus =
          tx.type === "data_purchase"
            ? provStatus === "completed"
              ? "completed"
              : provStatus === "pending_manual" || provStatus === "processing"
                ? "processing"
                : "pending"
            : tx.status; // guest orders stay 'success' (payment state)

        await executeQuery(
          `UPDATE transactions
           SET status = $1,
               metadata = metadata || $2::jsonb,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $3`,
          [
            newTxStatus,
            JSON.stringify({
              provider: "5stardata",
              provider_reference: provRef,
              provider_status: provStatus,
              provider_success: true,
              delivery_attempted: true,
              needs_manual_fulfil: false,
              delivery_failed: false,
              resent_at: new Date().toISOString(),
              resent_reason: "provider_api_fixed",
            }),
            tx.id,
          ]
        );
        placed++;
        console.log(`  OK → provider_ref=${provRef} status=${provStatus} tx_status=${newTxStatus}`);
      } else {
        await executeQuery(
          `UPDATE transactions
           SET metadata = metadata || $1::jsonb,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [
            JSON.stringify({
              provider_error: result.message || "Provider rejected resend",
              resend_attempted_at: new Date().toISOString(),
            }),
            tx.id,
          ]
        );
        failed++;
        console.log(`  FAIL → ${result.message || provStatus}`);
      }
    } catch (err) {
      if (err.code === "FIVESTARDATA_RATE_LIMIT") {
        console.log(`  RATE LIMITED — waiting ${err.retryAfter}s`);
        await sleep((err.retryAfter || 60) * 1000);
        // retry this order once after the window resets
        try {
          const result = await buyData(phone, providerPlanId);
          if (result.success && result.status !== "failed") {
            await executeQuery(
              `UPDATE transactions SET status = $1, metadata = metadata || $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
              [
                tx.type === "data_purchase" ? "processing" : tx.status,
                JSON.stringify({
                  provider: "5stardata",
                  provider_reference: result.reference || null,
                  provider_status: result.status,
                  provider_success: true,
                  delivery_attempted: true,
                  needs_manual_fulfil: false,
                  delivery_failed: false,
                  resent_at: new Date().toISOString(),
                }),
                tx.id,
              ]
            );
            placed++;
            console.log(`  OK (retry) → provider_ref=${result.reference}`);
            continue;
          }
        } catch (e2) {
          console.log(`  FAIL after retry → ${e2.message}`);
        }
        failed++;
        continue;
      }
      failed++;
      console.log(`  ERROR → ${err.message}`);
    }

    await sleep(BUY_DELAY_MS);
  }

  console.log(`\nDone. placed=${placed} failed=${failed} skipped=${skipped}`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
