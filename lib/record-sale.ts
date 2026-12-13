/**
 * Payload + result handling for the record_sale_atomic RPC
 * (supabase/migrations/20260915000016_record_sale_atomic.sql).
 *
 * The checkout route used to write the sale, its items, its payments and
 * the stock deduction as separate inserts and only console.warn when one
 * of them failed, which could leave a sale with no items or stock deducted
 * for a sale that never completed. The RPC performs all of those writes in
 * a single database transaction (locking the product rows first), so the
 * route now sends one call and either the whole sale exists or nothing
 * was written.
 *
 * This module only builds/validates the RPC payload and maps its errors;
 * the actual pricing rules live in lib/sale-pricing.ts (for the friendly
 * pre-check) and are re-applied inside the RPC from the locked product
 * rows, so the recorded totals are always the database's own.
 */

import { SalePricingError, type PricedSale } from "./sale-pricing";

export interface RecordSalePayment {
  payment_method: string;
  amount: number;
  transaction_ref: string | null;
}

export interface RecordSalePayload {
  p_invoice_no: string;
  p_store_id: string | null;
  p_cashier_id: string | null;
  p_discount_amount: number;
  p_tax_amount: number;
  p_items: Array<{ product_id: string; quantity: number }>;
  p_payments: RecordSalePayment[];
  p_notes: string | null;
}

export interface RecordedSale {
  sale: Record<string, unknown> & { id: string; invoice_no?: string };
  items: Array<Record<string, unknown>>;
  payments: Array<Record<string, unknown>>;
}

/**
 * Normalise the client's payment tenders into RPC rows. When no tenders
 * were sent, a single CASH tender for the resolved paid amount is recorded
 * (same behaviour as the old route). Amounts are re-checked here even
 * though resolvePayment already validated them, so a bad tender can never
 * reach the RPC.
 */
export function normalisePayments(
  payments: unknown,
  paidAmount: number
): RecordSalePayment[] {
  if (!Array.isArray(payments) || payments.length === 0) {
    return [
      { payment_method: "CASH", amount: paidAmount, transaction_ref: null },
    ];
  }
  return payments.map((p) => {
    const tender = (p ?? {}) as Record<string, unknown>;
    const amount = Number(tender.amount ?? 0);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new SalePricingError("Payment amount must be a non-negative number");
    }
    const method = tender.method ?? tender.payment_method;
    return {
      payment_method:
        typeof method === "string" && method.trim() ? method.trim() : "CASH",
      amount,
      transaction_ref:
        typeof tender.transaction_ref === "string" && tender.transaction_ref
          ? tender.transaction_ref
          : null,
    };
  });
}

export function buildRecordSalePayload(input: {
  invoiceNo: string;
  storeId?: string | null;
  cashierId?: string | null;
  priced: PricedSale;
  payments: unknown;
  paidAmount: number;
  notes?: unknown;
}): RecordSalePayload {
  return {
    p_invoice_no: input.invoiceNo,
    p_store_id: input.storeId || null,
    p_cashier_id: input.cashierId || null,
    p_discount_amount: input.priced.discountAmount,
    p_tax_amount: input.priced.taxAmount,
    // Only product ids + quantities cross into the RPC; prices, costs,
    // names and stock are re-read from the locked product rows there.
    p_items: input.priced.lines.map((line) => ({
      product_id: String(line.product.id),
      quantity: line.quantity,
    })),
    p_payments: normalisePayments(input.payments, input.paidAmount),
    p_notes:
      typeof input.notes === "string" && input.notes ? input.notes : null,
  };
}

/** Validate the RPC's jsonb result before the route builds an invoice. */
export function parseRecordedSale(data: unknown): RecordedSale {
  const result = (data ?? {}) as Record<string, unknown>;
  const sale = result.sale as RecordedSale["sale"] | undefined;
  if (!sale || typeof sale.id !== "string" || !sale.id) {
    throw new Error("Sale was not recorded");
  }
  return {
    sale,
    items: Array.isArray(result.items)
      ? (result.items as Array<Record<string, unknown>>)
      : [],
    payments: Array.isArray(result.payments)
      ? (result.payments as Array<Record<string, unknown>>)
      : [],
  };
}

/**
 * Map an RPC/PostgREST error to an HTTP status + message.
 * - VALIDATION: ... messages raised by the function are client errors.
 * - A missing function means the migration has not been applied yet;
 *   say so plainly instead of failing with a cryptic PostgREST error.
 *   There is deliberately no fallback to the old non-atomic writes.
 */
export function mapRecordSaleError(error: {
  message?: string;
  code?: string;
}): { status: number; message: string } {
  const message = error?.message || "Failed to create sale record";
  if (
    error?.code === "PGRST202" ||
    /could not find the function|record_sale_atomic.*does not exist/i.test(message)
  ) {
    return {
      status: 500,
      message:
        "Sale recording is not set up on the database yet. Apply migration 20260915000016_record_sale_atomic.sql and try again.",
    };
  }
  if (message.startsWith("VALIDATION: ")) {
    return { status: 400, message: message.slice("VALIDATION: ".length) };
  }
  return { status: 500, message };
}
