import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DataTable } from "./DataTable";
import { ConfirmDialog, ToastProvider, useToast } from "./overlay";
import { routeFor } from "./Scanner";
import { StatusBadge } from "./ui";
import { ApiError, errorText, qs } from "@/lib/api";
import { poSchema } from "./PoForm";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));

describe("StatusBadge", () => {
  it("humanizes workflow statuses and colour-codes by meaning", () => {
    const { rerender } = render(<StatusBadge status="PENDING_QC" />);
    expect(screen.getByText("Pending qc")).toHaveClass("text-amber-700");
    rerender(<StatusBadge status="REJECTED" />);
    expect(screen.getByText("Rejected")).toHaveClass("text-bad-700");
    rerender(<StatusBadge status="RELEASED" label="Ready" />);
    expect(screen.getByText("Ready")).toHaveClass("text-ok-700");
  });
});

type Row = { id: string; sku: string; qty: number };
const cols = [
  { key: "sku", header: "SKU", sortable: true, render: (r: Row) => r.sku },
  { key: "qty", header: "Qty", align: "right" as const, render: (r: Row) => r.qty },
];

describe("DataTable", () => {
  it("renders rows and fires row clicks (mouse and keyboard)", async () => {
    const onRow = vi.fn();
    render(<DataTable columns={cols} rows={[{ id: "1", sku: "RM-A", qty: 5 }]} rowKey={(r) => r.id} onRowClick={onRow} />);
    expect(screen.getByRole("columnheader", { name: "SKU" })).toBeInTheDocument();
    await userEvent.click(screen.getByText("RM-A"));
    fireEvent.keyDown(screen.getByText("RM-A").closest("tr")!, { key: "Enter" });
    expect(onRow).toHaveBeenCalledTimes(2);
  });

  it("shows empty and error states with retry", async () => {
    const { rerender } = render(<DataTable columns={cols} rows={[]} rowKey={(r) => r.id} empty={{ title: "No stock yet", hint: "Receive goods first." }} />);
    expect(screen.getByText("No stock yet")).toBeInTheDocument();
    const retry = vi.fn();
    rerender(<DataTable columns={cols} rows={undefined} rowKey={(r) => r.id} error={new Error("API down")} onRetry={retry} />);
    expect(screen.getByRole("alert")).toHaveTextContent("API down");
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(retry).toHaveBeenCalled();
  });

  it("toggles sort order and paginates", async () => {
    const onSort = vi.fn();
    const onPage = vi.fn();
    render(<DataTable columns={cols} rows={[{ id: "1", sku: "A", qty: 1 }]} rowKey={(r) => r.id} sort={{ key: "sku", order: "desc", onChange: onSort }} pagination={{ page: 1, totalPages: 3, total: 60, onPage }} />);
    await userEvent.click(screen.getByRole("button", { name: "SKU" }));
    expect(onSort).toHaveBeenCalledWith("sku", "asc");
    expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(onPage).toHaveBeenCalledWith(2);
    expect(screen.getByText("60 records")).toBeInTheDocument();
  });

  it("debounces search input", async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    render(<DataTable columns={cols} rows={[{ id: "1", sku: "A", qty: 1 }]} rowKey={(r) => r.id} search={{ value: "", onChange }} />);
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "bolt" } });
    expect(onChange).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(350));
    expect(onChange).toHaveBeenCalledWith("bolt");
    vi.useRealTimers();
  });
});

describe("ConfirmDialog and toasts", () => {
  it("confirms or cancels, and closes on Escape", async () => {
    const ok = vi.fn();
    const cancel = vi.fn();
    render(<ConfirmDialog open title="Cancel order" message="Supplier will stop." confirmLabel="Cancel order" danger onConfirm={ok} onCancel={cancel} />);
    expect(screen.getByRole("dialog", { name: "Cancel order" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel order" }));
    expect(ok).toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    expect(cancel).toHaveBeenCalled();
  });

  it("shows success and error toasts", async () => {
    function Btn() {
      const t = useToast();
      return <><button onClick={() => t.ok("Batch released")}>ok</button><button onClick={() => t.error("Quality hold")}>err</button></>;
    }
    render(<ToastProvider><Btn /></ToastProvider>);
    await userEvent.click(screen.getByText("ok"));
    await userEvent.click(screen.getByText("err"));
    expect(screen.getByRole("status")).toHaveTextContent("Batch released");
    expect(screen.getByRole("alert")).toHaveTextContent("Quality hold");
  });
});

describe("client helpers", () => {
  it("routes scan results to the right screen", () => {
    expect(routeFor({ kind: "ITEM", item: { id: "1", sku: "RM-BOLT-M6", name: "" } })).toBe("/inventory?q=RM-BOLT-M6");
    expect(routeFor({ kind: "BATCH", batch: { id: "b1", batchNumber: "B", workOrderId: "w1" } })).toBe("/work-orders/w1?batch=b1");
    expect(routeFor({ kind: "PURCHASE_ORDER", po: { id: "p1", number: "PO-1" } })).toBe("/purchase-orders/p1");
  });

  it("formats API errors including validation details and shortages", () => {
    expect(errorText(new ApiError(400, { code: "VALIDATION_ERROR", message: "Request validation failed", details: [{ path: "email", message: "Invalid email" }] }))).toBe("Request validation failed: email — Invalid email");
    expect(errorText(new ApiError(409, { code: "INSUFFICIENT_MATERIAL", message: "Not enough free stock", details: { shortages: [{ sku: "RM-CELL", required: 402 }] } }))).toContain("RM-CELL (needs 402)");
  });

  it("builds query strings without empty values", () => {
    expect(qs({ a: 1, b: "", c: undefined, d: "x y" })).toBe("?a=1&d=x+y");
  });

  it("validates purchase orders before they reach the API", () => {
    const base = { supplierId: "s", warehouseId: "w", expectedDate: "2999-01-01", lines: [{ itemId: "i", qtyOrdered: "5", unitPrice: "10" }] };
    expect(poSchema.safeParse(base).success).toBe(true);
    expect(poSchema.safeParse({ ...base, expectedDate: "2000-01-01" }).success).toBe(false);
    expect(poSchema.safeParse({ ...base, lines: [base.lines[0], base.lines[0]] }).success).toBe(false);
    expect(poSchema.safeParse({ ...base, lines: [{ itemId: "i", qtyOrdered: "0", unitPrice: "1" }] }).success).toBe(false);
  });
});
