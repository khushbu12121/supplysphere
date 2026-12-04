"use client";
import clsx from "clsx";
import {
  Activity, BarChart3, Boxes, ClipboardCheck, Factory, FileSpreadsheet, Gauge, Layers, LogOut, Menu, PackageCheck, ScanLine, ShieldAlert, ShoppingCart, Truck, Users, Warehouse, X,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { ROLE_LABEL, useAuth } from "@/lib/auth";
import { ScanBox } from "./Scanner";

interface NavItem {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  perm?: string;
  roles?: string[];
}

/** Navigation follows the physical material flow through the plant. */
const NAV: { group: string; items: NavItem[] }[] = [
  { group: "Overview", items: [{ href: "/", label: "Dashboard", icon: Gauge }] },
  {
    group: "Source",
    items: [
      { href: "/suppliers", label: "Suppliers", icon: Users, perm: "supplier:read", roles: ["ADMIN", "PROCUREMENT_OFFICER", "FINANCE_OFFICER", "QUALITY_INSPECTOR", "WAREHOUSE_OPERATOR", "PRODUCTION_PLANNER"] },
      { href: "/purchase-orders", label: "Purchase orders", icon: ShoppingCart, perm: "po:read" },
      { href: "/receipts", label: "Goods receipt", icon: PackageCheck, perm: "inventory:read" },
    ],
  },
  {
    group: "Store",
    items: [
      { href: "/inventory", label: "Inventory & ledger", icon: Warehouse, perm: "inventory:read" },
      { href: "/boms", label: "Bills of material", icon: Layers, perm: "inventory:read" },
    ],
  },
  {
    group: "Make",
    items: [
      { href: "/planning", label: "Planning (MRP)", icon: Boxes, perm: "planning:run" },
      { href: "/work-orders", label: "Work orders", icon: Factory, perm: "inventory:read" },
      { href: "/quality", label: "Quality", icon: ClipboardCheck, perm: "inventory:read" },
    ],
  },
  { group: "Ship", items: [{ href: "/dispatch", label: "Dispatch", icon: Truck, perm: "inventory:read" }] },
  {
    group: "Control",
    items: [
      { href: "/reports", label: "Reports", icon: BarChart3, perm: "analytics:read" },
      { href: "/integrations", label: "Integrations", icon: FileSpreadsheet, perm: "inventory:read" },
      { href: "/operations", label: "Operations & incidents", icon: ShieldAlert, perm: "inventory:read" },
      { href: "/audit", label: "Audit trail", icon: Activity, perm: "audit:read" },
    ],
  },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const { user, logout, can } = useAuth();
  const path = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  if (!user) return null;

  const visible = NAV.map((g) => ({ ...g, items: g.items.filter((i) => (!i.perm || can(i.perm)) && (!i.roles || i.roles.includes(user.role))) })).filter((g) => g.items.length);
  const isActive = (href: string) => (href === "/" ? path === "/" : path.startsWith(href));

  const nav = (
    <nav aria-label="Main" className="flex-1 overflow-y-auto px-2 py-3">
      {visible.map((g) => (
        <div key={g.group} className="mb-3">
          <div className="px-2.5 pb-1 text-[11.5px] font-medium text-graphite-300/70">{g.group}</div>
          {g.items.map((i) => (
            <Link
              key={i.href}
              href={i.href}
              onClick={() => setOpen(false)}
              aria-current={isActive(i.href) ? "page" : undefined}
              className={clsx(
                "flex items-center gap-2.5 rounded px-2.5 py-1.5 text-[13.5px]",
                isActive(i.href) ? "bg-graphite-800 text-white shadow-[inset_3px_0_0_#E8A317]" : "text-graphite-300 hover:bg-graphite-800/60 hover:text-white",
              )}
            >
              <i.icon className="h-4 w-4 shrink-0" />
              {i.label}
            </Link>
          ))}
        </div>
      ))}
    </nav>
  );

  const userBlock = (
    <div className="border-t border-graphite-800 px-3 py-3">
      <div className="truncate text-[13px] font-medium text-white">{user.name}</div>
      <div className="truncate text-[12px] text-graphite-300">{ROLE_LABEL[user.role]}</div>
      <button
        className="mt-2 inline-flex items-center gap-1.5 text-[12.5px] text-graphite-300 hover:text-white"
        onClick={async () => {
          await logout();
          router.replace("/login");
        }}
      >
        <LogOut className="h-3.5 w-3.5" /> Sign out
      </button>
    </div>
  );

  const brand = (
    <div className="flex h-14 items-center gap-2 px-4">
      <svg viewBox="0 0 24 24" className="h-6 w-6" aria-hidden>
        <circle cx="12" cy="12" r="10" fill="none" stroke="#E8A317" strokeWidth="2.2" />
        <path d="M5 12h14M12 5v14" stroke="#A9B8C3" strokeWidth="1.6" />
      </svg>
      <span className="font-display text-[19px] font-semibold tracking-tight text-white">SupplySphere</span>
    </div>
  );

  return (
    <div className="min-h-screen lg:pl-60">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col bg-graphite-900 lg:flex">
        {brand}
        {nav}
        {userBlock}
      </aside>
      {open && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-graphite-950/50" onClick={() => setOpen(false)} />
          <aside className="absolute inset-y-0 left-0 flex w-64 flex-col bg-graphite-900">
            <div className="flex items-center justify-between pr-2">
              {brand}
              <button className="text-graphite-300" onClick={() => setOpen(false)} aria-label="Close menu">
                <X className="h-5 w-5" />
              </button>
            </div>
            {nav}
            {userBlock}
          </aside>
        </div>
      )}
      <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-surface-line bg-surface/95 px-4 backdrop-blur lg:px-6">
        <button className="btn-ghost btn-sm lg:hidden" onClick={() => setOpen(true)} aria-label="Open menu">
          <Menu className="h-5 w-5" />
        </button>
        {user.role !== "SUPPLIER" && (
          <div className="flex w-full max-w-md items-center gap-2">
            <ScanLine className="hidden h-4 w-4 text-ink-faint sm:block" aria-hidden />
            <ScanBox />
          </div>
        )}
        <div className="ml-auto hidden text-[12.5px] text-ink-soft sm:block">
          {user.warehouseIds === null ? "All plants" : user.role === "SUPPLIER" ? "Supplier portal" : `${user.warehouseIds.length} warehouse${user.warehouseIds.length === 1 ? "" : "s"}`}
        </div>
      </header>
      <main className="mx-auto max-w-[1440px] px-4 py-6 lg:px-6">{children}</main>
    </div>
  );
}
