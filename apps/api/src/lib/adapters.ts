/**
 * Integration adapters. BOTH ARE SANDBOX MOCKS — no real supplier or carrier is called.
 * They behave like remote systems (latency, transient failures, idempotency keys,
 * signed webhooks) so retry/idempotency logic can be exercised and tested.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config";

export class TransientError extends Error {
  transient = true;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function maybeFail(key: string, forceFlaky: boolean) {
  if (forceFlaky || Math.random() < config.mockFailureRate) {
    throw new TransientError(`Simulated upstream timeout for ${key}`);
  }
}

/** Retry with exponential backoff — only for operations that are idempotent upstream. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, attempts = 3, baseMs = 100): Promise<T> {
  let last: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn(i);
    } catch (e) {
      last = e;
      if (!(e as TransientError).transient || i === attempts) break;
      await sleep(baseMs * 2 ** (i - 1));
    }
  }
  throw last;
}

// ------------------------------------------------------------- Supplier API (mock)
const supplierInbox = new Map<string, { confirmationId: string; promisedDate: string }>();

export const supplierApi = {
  mocked: true,
  /** Transmit a PO. Upstream dedupes on idempotencyKey, so retries are safe. */
  async sendPurchaseOrder(input: { supplierCode: string; endpoint?: string | null; poNumber: string; expectedDate: Date; lines: { sku: string; qty: number }[]; idempotencyKey: string }) {
    await sleep(15);
    maybeFail(input.poNumber, input.endpoint === "mock://flaky");
    const existing = supplierInbox.get(input.idempotencyKey);
    if (existing) return { ...existing, duplicate: true };
    const promised = new Date(input.expectedDate);
    // Deterministic "supplier behaviour": suppliers with code ending in an odd digit promise +2 days.
    if (/[13579]$/.test(input.supplierCode)) promised.setDate(promised.getDate() + 2);
    const res = {
      confirmationId: "SCONF-" + createHash("sha1").update(input.idempotencyKey).digest("hex").slice(0, 10).toUpperCase(),
      promisedDate: promised.toISOString(),
    };
    supplierInbox.set(input.idempotencyKey, res);
    return { ...res, duplicate: false };
  },
  /** Supplier catalogue/price check used by the PO form. */
  async quote(supplierCode: string, sku: string) {
    await sleep(5);
    const h = parseInt(createHash("md5").update(supplierCode + sku).digest("hex").slice(0, 6), 16);
    return { supplierCode, sku, unitPrice: Number((10 + (h % 9000) / 100).toFixed(2)), leadTimeDays: 3 + (h % 10), mocked: true };
  },
};

// ------------------------------------------------------------- Shipping provider (mock)
const shipments = new Map<string, { trackingNumber: string; labelRef: string; createdAt: number }>();

export const shippingProvider = {
  mocked: true,
  carriers: ["SANDBOX-EXPRESS", "SANDBOX-FREIGHT"],
  async createShipment(input: { reference: string; carrier: string; weightKg: number; to: string; idempotencyKey: string }) {
    await sleep(15);
    maybeFail(input.reference, false);
    const prior = shipments.get(input.idempotencyKey);
    if (prior) return { ...prior, duplicate: true };
    const trackingNumber = `SBX${createHash("sha1").update(input.idempotencyKey).digest("hex").slice(0, 12).toUpperCase()}`;
    const rec = { trackingNumber, labelRef: `label://${trackingNumber}.pdf`, createdAt: Date.now() };
    shipments.set(input.idempotencyKey, rec);
    return { ...rec, duplicate: false };
  },
  /** Simulated tracking progression based on elapsed time. */
  track(trackingNumber: string, createdAt: Date) {
    const mins = (Date.now() - createdAt.getTime()) / 60000;
    const steps = ["LABEL_CREATED", "PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED"];
    const idx = Math.min(steps.length - 1, Math.floor(mins / 2));
    return { trackingNumber, status: steps[idx], events: steps.slice(0, idx + 1).map((s, i) => ({ status: s, at: new Date(createdAt.getTime() + i * 120000).toISOString() })) };
  },
  sign(body: string) {
    return createHmac("sha256", config.webhookSecret).update(body).digest("hex");
  },
  verify(body: string, signature: string | undefined) {
    if (!signature) return false;
    const expected = Buffer.from(this.sign(body));
    const got = Buffer.from(signature);
    return expected.length === got.length && timingSafeEqual(expected, got);
  },
};
