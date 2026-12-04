const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
const num = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 });

export const money = (v: number | null | undefined) => (v === null || v === undefined ? "—" : inr.format(v));
export const qty = (v: number | null | undefined, unit?: string) => (v === null || v === undefined ? "—" : `${num.format(v)}${unit ? ` ${unit}` : ""}`);
export const pct = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${num.format(v)}%`);

export function date(v: string | Date | null | undefined) {
  if (!v) return "—";
  return new Date(v).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}
export function dateTime(v: string | Date | null | undefined) {
  if (!v) return "—";
  return new Date(v).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}
export function relDays(v: string | Date) {
  const d = Math.round((new Date(v).getTime() - Date.now()) / 86400000);
  if (d === 0) return "today";
  return d > 0 ? `in ${d}d` : `${-d}d ago`;
}
export const humanize = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, " ");
export const isoDay = (d: Date) => d.toISOString().slice(0, 10);
