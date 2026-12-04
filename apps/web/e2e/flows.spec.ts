import { Browser, expect, Page, test } from "@playwright/test";

const PASSWORD = "SupplySphere@2026";
const E2E_RUN_ID = Date.now().toString(36);
const E2E_BATCH_NUMBER = `BATCH-E2E-${E2E_RUN_ID}`;
const E2E_SHIP_CUSTOMER = `E2E Cycles ${E2E_RUN_ID}`;
const E2E_HOLD_CUSTOMER = `Hold Test ${E2E_RUN_ID}`;

async function signIn(browser: Browser, email: string): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.getByLabel("Work email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL("/");
  return page;
}

// Toasts live in our own polite live region (Next.js also renders a hidden role=alert announcer).
const toast = (page: Page) => page.getByTestId("toasts").locator("> div").last();

test("unauthenticated users are sent to login; bad credentials show an error", async ({ page }) => {
  await page.goto("/work-orders");
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel("Work email").fill("admin@supplysphere.test");
  await page.getByLabel("Password").fill("wrong");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Invalid email or password" })).toBeVisible();
});

test("navigation and dashboard differ by role", async ({ browser }) => {
  const supplier = await signIn(browser, "supplier@supplysphere.test");
  await expect(supplier.getByRole("heading", { name: /Welcome/ })).toBeVisible();
  const nav = supplier.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "Purchase orders" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Inventory & ledger" })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Audit trail" })).toHaveCount(0);

  const quality = await signIn(browser, "quality@supplysphere.test");
  await expect(quality.getByRole("heading", { name: "Batches waiting for quality" })).toBeVisible();
  await expect(quality.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Planning (MRP)" })).toHaveCount(0);
});

test("procure to stock: create → approve → send → receive; duplicate delivery note is refused", async ({ browser }) => {
  const buyer = await signIn(browser, "procurement@supplysphere.test");
  await buyer.goto("/purchase-orders");
  await buyer.getByRole("button", { name: "New purchase order" }).click();
  const dlg = buyer.getByRole("dialog", { name: "New purchase order" });
  await dlg.getByLabel("Supplier", { exact: true }).selectOption({ label: "SUP-ALUCO — Deccan Alloys Pvt Ltd (synthetic)" });
  await dlg.getByLabel("Deliver to").selectOption({ label: "WH-PUNE — Pune Main Warehouse" });
  await dlg.getByLabel("Item for line 1").selectOption({ label: "RM-PAINT-PWD — Powder coat paint, graphite (KG)" });
  await dlg.getByLabel("Quantity for line 1").fill("25");
  await dlg.getByRole("button", { name: "Save as draft" }).click();
  await expect(buyer).toHaveURL(/\/purchase-orders\/.+/);
  const poUrl = buyer.url();
  await buyer.getByRole("button", { name: "Submit for approval" }).click();
  await expect(buyer.getByText("Pending approval").first()).toBeVisible();

  const finance = await signIn(browser, "finance@supplysphere.test");
  await finance.goto(poUrl);
  await finance.getByRole("button", { name: "Approve" }).click();
  await finance.getByRole("dialog").getByRole("button", { name: "Approve" }).click();
  await expect(finance.getByText("Approved", { exact: true }).first()).toBeVisible();

  await buyer.reload();
  await buyer.getByRole("button", { name: "Send to supplier" }).click();
  await buyer.getByRole("dialog").getByRole("button", { name: "Send to supplier" }).click();
  await expect(buyer.getByText("Sent", { exact: true }).first()).toBeVisible();

  const wh = await signIn(browser, "warehouse@supplysphere.test");
  await wh.goto(poUrl);
  await wh.getByRole("button", { name: "Receive goods" }).click();
  let rdlg = wh.getByRole("dialog");
  await rdlg.getByLabel("Supplier delivery note").fill("DN-E2E-0001");
  await rdlg.getByLabel("Accepted qty RM-PAINT-PWD").fill("10");
  await rdlg.getByRole("button", { name: "Post goods receipt" }).click();
  await expect(toast(wh)).toContainText("posted to stock");
  await expect(wh.getByText("Partially received").first()).toBeVisible();

  await wh.getByRole("button", { name: "Receive goods" }).click();
  rdlg = wh.getByRole("dialog");
  await rdlg.getByLabel("Supplier delivery note").fill("DN-E2E-0001");
  await rdlg.getByLabel("Accepted qty RM-PAINT-PWD").fill("5");
  await rdlg.getByRole("button", { name: "Post goods receipt" }).click();
  await expect(toast(wh)).toContainText("already received");
});

test("make to ship: reserve → produce batch → QC release → dispatch with tracking", async ({ browser }) => {
  const planner = await signIn(browser, "planner@supplysphere.test");
  await expect(planner.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Work orders" })).toBeVisible();
  await planner.goto("/work-orders");
  await planner.getByRole("button", { name: "Plan work order" }).click();
  const d = planner.getByRole("dialog");
  await d.getByLabel("Product").selectOption({ label: "SF-FRAME-AL" });
  await d.getByLabel("Quantity").fill("2");
  await d.getByLabel("Warehouse").selectOption({ label: "WH-PUNE" });
  await d.getByRole("button", { name: "Plan work order" }).click();
  await expect(planner).toHaveURL(/\/work-orders\/.+/);
  await expect(planner.getByRole("heading", { name: /Material check/ })).toBeVisible();
  await planner.getByRole("button", { name: "Reserve materials" }).click();
  await expect(planner.getByRole("heading", { name: "Reserved materials" })).toBeVisible();
  await planner.getByRole("button", { name: "Release to floor" }).click();
  await planner.getByRole("button", { name: "Start production" }).click();
  await planner.getByRole("button", { name: "Record output" }).click();
  await planner.getByRole("dialog").getByLabel("Batch number").fill(E2E_BATCH_NUMBER);
  await planner.getByRole("dialog").getByRole("button", { name: "Record batch" }).click();
  await expect(planner.getByRole("cell", { name: E2E_BATCH_NUMBER })).toBeVisible();

  // Trace shows raw-material lots back to supplier receipts.
  await planner.getByRole("button", { name: "Trace" }).click();
  await expect(planner.getByRole("dialog", { name: "Batch traceability" })).toContainText("RM-ALU-TUBE");
  await expect(planner.getByRole("dialog", { name: "Batch traceability" })).toContainText(/GRN-/);
  await planner.keyboard.press("Escape");

  const qa = await signIn(browser, "quality@supplysphere.test");
  await qa.goto("/quality");
  const row = qa.getByRole("row", { name: new RegExp(E2E_BATCH_NUMBER) });
  await row.getByRole("button", { name: "Pass" }).click();
  await qa.getByRole("dialog").getByRole("button", { name: "Pass batch" }).click();
  await expect(toast(qa)).toContainText("Passed");
  await qa.getByRole("row", { name: new RegExp(E2E_BATCH_NUMBER) }).getByRole("button", { name: "Release for dispatch" }).click();
  await qa.getByRole("dialog").getByRole("button", { name: "Release batch" }).click();
  await expect(toast(qa)).toContainText("Released");

  const wh = await signIn(browser, "warehouse@supplysphere.test");
  await wh.goto("/dispatch");
  await wh.getByRole("button", { name: "New dispatch order" }).click();
  const dd = wh.getByRole("dialog");
  await dd.getByLabel("Customer").fill(E2E_SHIP_CUSTOMER);
  await dd.getByLabel("Delivery address").fill("42 Test Lane, Synthetic City");
  const opt = await dd.getByLabel("Batch 1").locator("option", { hasText: E2E_BATCH_NUMBER }).getAttribute("value");
  await dd.getByLabel("Batch 1").selectOption(opt!);
  await dd.getByLabel("Qty 1").fill("1");
  await dd.getByRole("button", { name: "Create dispatch order" }).click();
  const drow = wh.getByRole("row", { name: new RegExp(E2E_SHIP_CUSTOMER) });
  await drow.getByRole("button", { name: "Allocate" }).click();
  await expect(drow.getByText("Allocated")).toBeVisible();
  await drow.getByRole("button", { name: "Ship" }).click();
  await wh.getByRole("dialog").getByRole("button", { name: "Ship now" }).click();
  await expect(toast(wh)).toContainText("tracking SBX");
});

test("quality hold blocks dispatch allocation in the UI", async ({ browser }) => {
  const wh = await signIn(browser, "warehouse@supplysphere.test");
  // Seeded batch on hold: create a dispatch for it directly via the API, then try to allocate in the UI.
  const res = await wh.evaluate(async (customerName: string) => {
    const rt = sessionStorage.getItem("ss.refresh");
    const r = await fetch("/api/v1/auth/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: rt }) });
    const { data } = await r.json();
    sessionStorage.setItem("ss.refresh", data.refreshToken);
    const h = { authorization: `Bearer ${data.accessToken}`, "content-type": "application/json" };
    const batches = await (await fetch("/api/v1/batches?status=ON_HOLD", { headers: h })).json();
    const b = batches.data[0];
    const d = await fetch("/api/v1/dispatch", { method: "POST", headers: h, body: JSON.stringify({ customerName, shipToAddress: "1 Hold Street, Synthetic City", warehouseId: b.warehouseId, requestedDate: new Date().toISOString(), lines: [{ batchId: b.id, qty: 1 }] }) });
    return d.status;
  }, E2E_HOLD_CUSTOMER);
  expect(res).toBe(201);
  await wh.goto("/dispatch");
  const holdRow = wh.getByRole("row", { name: new RegExp(E2E_HOLD_CUSTOMER) });
  await expect(holdRow).toHaveCount(1);
  await holdRow.getByRole("button", { name: "Allocate" }).click();
  await expect(toast(wh)).toContainText("only quality-RELEASED batches can be dispatched");
});

test("operations console reports seeded incidents and the scanner resolves a batch", async ({ browser }) => {
  const admin = await signIn(browser, "admin@supplysphere.test");
  await admin.goto("/operations");
  await expect(admin.getByRole("button", { name: /Failed work order/ })).toContainText("1");
  await admin.getByRole("button", { name: /Failed work order/ }).click();
  await expect(admin.getByText(/Winding machine/)).toBeVisible();
  await admin.getByLabel("Scan code").fill("BATCH-001001");
  await admin.getByLabel("Scan code").press("Enter");
  await expect(admin).toHaveURL(/\/work-orders\/.+\?batch=/);
});
