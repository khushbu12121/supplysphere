"use client";
import { useState } from "react";
import { z } from "zod";
import { Field } from "@/components/ui";
import { api } from "@/lib/api";
import { useAction } from "@/lib/hooks";

export const supplierSchema = z.object({
  code: z.string().regex(/^SUP-[A-Z0-9]{2,10}$/, "Use the form SUP-ABC (capitals and digits)"),
  name: z.string().min(2, "Enter the supplier's legal name"),
  email: z.string().email("Enter a valid email address"),
  leadTimeDays: z.coerce.number().int().min(0, "Lead time can't be negative").max(365),
  paymentTerms: z.enum(["NET15", "NET30", "NET45", "NET60", "PREPAID"]),
});

export function SupplierForm({ onDone }: { onDone: () => void }) {
  const [v, setV] = useState({ code: "", name: "", email: "", leadTimeDays: "7", paymentTerms: "NET30" });
  const [err, setErr] = useState<Record<string, string>>({});
  const create = useAction((b: object) => api.post("/suppliers", b), { success: "Supplier added", invalidate: ["/suppliers"], onSuccess: onDone });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setV({ ...v, [k]: e.target.value });
  return (
    <form
      id="supplier-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const p = supplierSchema.safeParse(v);
        if (!p.success) return setErr(Object.fromEntries(Object.entries(p.error.flatten().fieldErrors).map(([k, m]) => [k, m?.[0] ?? ""])));
        setErr({});
        create.mutate(p.data);
      }}
      className="grid gap-3 sm:grid-cols-2"
    >
      <Field label="Supplier code" error={err.code} hint="e.g. SUP-ACME">
        <input className="input" value={v.code} onChange={set("code")} />
      </Field>
      <Field label="Name" error={err.name}>
        <input className="input" value={v.name} onChange={set("name")} />
      </Field>
      <Field label="Orders email" error={err.email}>
        <input className="input" type="email" value={v.email} onChange={set("email")} />
      </Field>
      <Field label="Lead time (days)" error={err.leadTimeDays}>
        <input className="input num" type="number" value={v.leadTimeDays} onChange={set("leadTimeDays")} />
      </Field>
      <Field label="Payment terms">
        <select className="input" value={v.paymentTerms} onChange={set("paymentTerms")}>
          {["NET15", "NET30", "NET45", "NET60", "PREPAID"].map((t) => <option key={t}>{t}</option>)}
        </select>
      </Field>
      <div className="flex items-end justify-end sm:col-span-2">
        <button className="btn-primary" disabled={create.isPending}>{create.isPending ? "Adding…" : "Add supplier"}</button>
      </div>
    </form>
  );
}
