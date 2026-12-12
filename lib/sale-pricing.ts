/**
 * Server-authoritative sale pricing.
 *
 * The client only chooses WHICH products and HOW MANY. Unit prices, costs,
 * product names and stock always come from the `products` rows fetched on
 * the server, so a tampered request cannot sell an item for 1 taka, inflate
 * profit by understating cost, or invent a product that does not exist.
 */

export interface PricedProduct {
  id: string;
  name?: string | null;
  sell_price?: number | string | null;
  buy_price?: number | string | null;
  stock?: number | string | null;
}

export interface PricedLine {
  product: PricedProduct;
  quantity: number;
  unitPrice: number;
  unitCost: number;
  subtotal: number;
  profit: number;
}

export interface PricedSale {
  lines: PricedLine[];
  subtotal: number;
  discountAmount: number;
  taxAmount: number;
  total: number;
}

export class SalePricingError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const round2 = (n: number) => Number(n.toFixed(2));

function finiteNonNegative(value: unknown, label: string): number {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0) {
    throw new SalePricingError(`${label} must be a non-negative number`);
  }
  return n;
}

/**
 * Price a cart from database product rows.
 *
 * - Every cart line must reference an existing product id; unknown ids are
 *   rejected before anything is written.
 * - Duplicate lines for the same product are merged, so stock is deducted
 *   once for the combined quantity.
 * - Any price/cost/name/stock fields sent by the client are ignored.
 * - Discount is a legitimate cashier decision, so it is accepted but
 *   clamped to the server-computed subtotal; tax must be non-negative.
 *   Total = subtotal - discount + tax (same formula as lib/pos-engine.ts).
 */
export function priceSale(
  cart: unknown,
  products: PricedProduct[],
  options: { discountAmount?: unknown; taxAmount?: unknown } = {}
): PricedSale {
  if (!Array.isArray(cart) || cart.length === 0) {
    throw new SalePricingError("Cart cannot be empty");
  }

  const byId = new Map(products.map((p) => [String(p.id), p]));
  const quantities = new Map<string, number>();

  for (const item of cart as Array<Record<string, unknown>>) {
    const id = item?.id;
    if (typeof id !== "string" || !id.trim()) {
      throw new SalePricingError("Every cart item must reference a product");
    }
    const quantity = Number(item.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new SalePricingError("Cart item quantity must be greater than zero");
    }
    quantities.set(id, (quantities.get(id) ?? 0) + quantity);
  }

  const lines: PricedLine[] = [];
  let subtotal = 0;

  for (const [id, quantity] of quantities) {
    const product = byId.get(id);
    if (!product) {
      throw new SalePricingError("A cart item is not a known product");
    }
    const unitPrice = Number(product.sell_price);
    const unitCost = Number(product.buy_price ?? 0);
    if (!Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(unitCost) || unitCost < 0) {
      throw new SalePricingError(
        `Product "${product.name || id}" has an invalid price in the catalogue`,
        500
      );
    }
    const lineSubtotal = round2(unitPrice * quantity);
    subtotal = round2(subtotal + lineSubtotal);
    lines.push({
      product,
      quantity,
      unitPrice,
      unitCost,
      subtotal: lineSubtotal,
      profit: round2((unitPrice - unitCost) * quantity),
    });
  }

  const discountAmount = Math.min(
    subtotal,
    round2(finiteNonNegative(options.discountAmount, "Discount"))
  );
  const taxAmount = round2(finiteNonNegative(options.taxAmount, "Tax"));
  const total = round2(Math.max(0, subtotal - discountAmount + taxAmount));

  return { lines, subtotal, discountAmount, taxAmount, total };
}

/**
 * Resolve how much was actually tendered. When payment tenders are sent,
 * their sum is the paid amount (a separate client-sent paid_amount cannot
 * disagree with the tenders); otherwise fall back to paid_amount, then to
 * the full total. Change/due are always derived here, never trusted.
 */
export function resolvePayment(
  total: number,
  payments: unknown,
  paidAmount: unknown
): { paid: number; change: number; due: number; status: "PAID" | "PARTIAL" | "DUE" } {
  let paid: number;
  if (Array.isArray(payments) && payments.length > 0) {
    paid = round2(
      (payments as Array<Record<string, unknown>>).reduce(
        (sum, p) => sum + finiteNonNegative(p?.amount, "Payment amount"),
        0
      )
    );
  } else if (paidAmount !== undefined && paidAmount !== null) {
    paid = round2(finiteNonNegative(paidAmount, "Paid amount"));
  } else {
    paid = total;
  }
  const due = round2(Math.max(0, total - paid));
  const change = round2(Math.max(0, paid - total));
  return { paid, change, due, status: due <= 0 ? "PAID" : paid > 0 ? "PARTIAL" : "DUE" };
}
