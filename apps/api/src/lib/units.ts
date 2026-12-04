import { Prisma, D, DecValue, prisma } from "./prisma";
import { unprocessable } from "./errors";

let cache: { at: number; map: Map<string, Prisma.Decimal> } | null = null;

async function table() {
  if (cache && Date.now() - cache.at < 60_000) return cache.map;
  const rows = await prisma.unitConversion.findMany();
  const map = new Map<string, Prisma.Decimal>();
  for (const r of rows) {
    map.set(`${r.fromUnit}>${r.toUnit}`, D(r.factor));
    map.set(`${r.toUnit}>${r.fromUnit}`, D(1).div(D(r.factor)));
  }
  cache = { at: Date.now(), map };
  return map;
}

export function clearUnitCache() {
  cache = null;
}

/** Convert a quantity between units, e.g. 250 G → 0.25 KG. Throws for unknown pairs. */
export async function convert(qty: DecValue, from: string, to: string): Promise<Prisma.Decimal> {
  if (from === to) return D(qty);
  const f = (await table()).get(`${from}>${to}`);
  if (!f) throw unprocessable("UNIT_CONVERSION_MISSING", `No conversion from ${from} to ${to}`);
  return D(qty).mul(f).toDecimalPlaces(6);
}
