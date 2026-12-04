"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";
import { Field } from "@/components/ui";
import { errorText } from "@/lib/api";
import { ROLE_LABEL, Role, useAuth } from "@/lib/auth";

const schema = z.object({ email: z.string().email("Enter a valid email address"), password: z.string().min(1, "Enter your password") });

// Synthetic demo accounts created by the seed script (local/demo use only).
const DEMO: [Role, string, string][] = [
  ["ADMIN", "admin@supplysphere.test", "Everything, all plants"],
  ["PROCUREMENT_OFFICER", "procurement@supplysphere.test", "POs; approves up to ₹2.5 lakh"],
  ["FINANCE_OFFICER", "finance@supplysphere.test", "Approves up to ₹50 lakh, audit"],
  ["WAREHOUSE_OPERATOR", "warehouse@supplysphere.test", "Pune warehouse only"],
  ["PRODUCTION_PLANNER", "planner@supplysphere.test", "BOMs, MRP, work orders"],
  ["QUALITY_INSPECTOR", "quality@supplysphere.test", "Inspections, holds, releases"],
  ["SUPPLIER", "supplier@supplysphere.test", "Deccan Alloys portal"],
];

export default function LoginPage() {
  const { login } = useAuth();
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<{ email?: string; password?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const p = schema.safeParse({ email, password });
    if (!p.success) {
      const f = p.error.flatten().fieldErrors;
      return setErrors({ email: f.email?.[0], password: f.password?.[0] });
    }
    setBusy(true);
    setErrors({});
    try {
      await login(email, password);
      router.replace("/");
    } catch (err) {
      setErrors({ form: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-screen lg:grid-cols-[1fr_520px]">
      <div className="flex items-center justify-center px-6 py-12">
        <form onSubmit={submit} noValidate className="w-full max-w-sm">
          <div className="mb-8 flex items-center gap-2">
            <svg viewBox="0 0 24 24" className="h-7 w-7" aria-hidden>
              <circle cx="12" cy="12" r="10" fill="none" stroke="#E8A317" strokeWidth="2.2" />
              <path d="M5 12h14M12 5v14" stroke="#5E7587" strokeWidth="1.6" />
            </svg>
            <span className="font-display text-[22px] font-semibold">SupplySphere</span>
          </div>
          <h1 className="text-[30px] font-semibold leading-tight">Sign in to the plant</h1>
          <p className="mb-6 mt-1 text-ink-soft">Procurement, stores, production and quality in one ledger.</p>
          <div className="space-y-4">
            <Field label="Work email" error={errors.email}>
              <input className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
            </Field>
            <Field label="Password" error={errors.password}>
              <input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            {errors.form && <p role="alert" className="rounded border border-bad-600/30 bg-bad-50 px-3 py-2 text-[13px] text-bad-700">{errors.form}</p>}
            <button className="btn-primary h-10 w-full" disabled={busy}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
          </div>
        </form>
      </div>
      <aside className="hidden flex-col justify-center bg-graphite-900 px-10 py-12 text-graphite-300 lg:flex">
        <h2 className="text-[20px] font-semibold text-white">Demo accounts</h2>
        <p className="mb-5 mt-1 text-[13px]">Synthetic users from the seed. Password for all: <code className="rounded bg-graphite-800 px-1.5 py-0.5 text-amber-400">SupplySphere@2026</code></p>
        <ul className="divide-y divide-graphite-800 border-y border-graphite-800">
          {DEMO.map(([role, mail, scope]) => (
            <li key={mail}>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-3 py-2.5 text-left hover:text-white"
                onClick={() => {
                  setEmail(mail);
                  setPassword("SupplySphere@2026");
                }}
              >
                <span>
                  <span className="block text-[14px] font-medium text-white">{ROLE_LABEL[role]}</span>
                  <span className="block text-[12.5px]">{scope}</span>
                </span>
                <span className="text-[12px] text-graphite-500">{mail.split("@")[0]}</span>
              </button>
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}
