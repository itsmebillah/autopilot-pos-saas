import { supabase } from "@/lib/supabase";
import { NextResponse } from "next/server";
import { generateInvoiceNumber, buildInvoiceData } from "@/lib/invoice-engine";
import { requireShopAuth } from "@/lib/auth-guard";
import { priceSale, resolvePayment } from "@/lib/sale-pricing";
import {
  buildRecordSalePayload,
  mapRecordSaleError,
  parseRecordedSale,
} from "@/lib/record-sale";

export async function POST(req: Request) {
  try {
    const session = await requireShopAuth();

    const body = await req.json();
    const {
      cart = [],
      customer_name,
      customer_phone,
      discount_amount = 0,
      tax_amount = 0,
      paid_amount,
      payments = [],
      notes,
    } = body;
    // Deliberately NOT read from the client: total, change_amount,
    // due_amount and every per-item price/cost/name/stock field. Prices
    // are re-read from the products table below (see lib/sale-pricing.ts),
    // so a tampered request cannot under-price a sale or fake profit.

    if (!Array.isArray(cart) || cart.length === 0) {
      return NextResponse.json(
        { success: false, message: "Cart cannot be empty" },
        { status: 400 }
      );
    }

    // 0. Re-price the cart server-side from the database. This is the
    // friendly pre-check (unknown products / bad quantities fail with a
    // 400 before anything is written); the RPC below re-applies the same
    // rules from the locked product rows, so the recorded totals are the
    // database's own even if a price changes in between.
    const productIds = [
      ...new Set(
        cart
          .map((item: any) => item?.id)
          .filter((id: unknown): id is string => typeof id === "string" && id.trim() !== "")
      ),
    ];
    const { data: dbProducts, error: productsError } = await supabase
      .from("products")
      .select("id, name, sell_price, buy_price, stock")
      .in("id", productIds);

    if (productsError) {
      return NextResponse.json(
        { success: false, message: "Failed to load product prices" },
        { status: 500 }
      );
    }

    // Throws SalePricingError (400) for unknown products / bad quantities /
    // negative discount or tax, before anything is written.
    const priced = priceSale(cart, dbProducts || [], {
      discountAmount: discount_amount,
      taxAmount: tax_amount,
    });
    const payment = resolvePayment(priced.total, payments, paid_amount);

    const invoice_no = generateInvoiceNumber("STA");

    // 1. Record the whole sale atomically. record_sale_atomic inserts the
    // sale, its items and its payment tenders, deducts stock (locking the
    // product rows first, so concurrent checkouts cannot race) and writes
    // the stock_movements ledger — all in ONE database transaction. If any
    // step fails, everything rolls back; there is no half-written sale and
    // no warn-and-continue. Requires migration
    // 20260915000016_record_sale_atomic.sql to be applied.
    const { data: recordedData, error: recordError } = await supabase.rpc(
      "record_sale_atomic",
      buildRecordSalePayload({
        invoiceNo: invoice_no,
        storeId: session.store?.id || null,
        cashierId: session.user?.id || null,
        priced,
        payments,
        paidAmount: payment.paid,
        notes,
      })
    );

    if (recordError) {
      const { status, message } = mapRecordSaleError(recordError);
      return NextResponse.json({ success: false, message }, { status });
    }

    // Throws (500) if the RPC returned no sale, rather than issuing an
    // invoice for a sale that was never recorded.
    const recorded = parseRecordedSale(recordedData);
    const saleData = recorded.sale;

    // 2. Fetch Store Settings to build complete Invoice snapshot. The
    // invoice is built from the rows the RPC actually recorded, so it can
    // never disagree with the database.
    const { data: settings } = await supabase
      .from("settings")
      .select("*")
      .limit(1)
      .single();

    const saleSnapshot = {
      ...saleData,
      customer_name,
      customer_phone,
      biller_name: session.profile.fullName,
    };

    const invoice = buildInvoiceData(
      saleSnapshot,
      recorded.items,
      recorded.payments,
      settings || {}
    );

    return NextResponse.json({
      success: true,
      invoice_no: saleData.invoice_no || invoice_no,
      sale_id: saleData.id,
      invoice,
    });
  } catch (err: unknown) {
    const error = err as Error & { status?: number };
    return NextResponse.json(
      { success: false, message: error.message || "Server Error" },
      { status: error.status || 500 }
    );
  }
}
