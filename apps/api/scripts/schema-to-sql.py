#!/usr/bin/env python3
"""Offline fallback for `prisma migrate diff --from-empty`.

The sandbox this project was built in cannot download Prisma's Rust schema-engine,
so this script emits the initial migration SQL from schema.prisma using Prisma's
own naming conventions (Table_column_key, Table_col_fkey, ...). On a normal machine
you can regenerate/verify with:
  npx prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script
"""
import re
import sys

SCALARS = {
    "String": "TEXT", "Int": "INTEGER", "BigInt": "BIGINT", "Boolean": "BOOLEAN",
    "DateTime": "TIMESTAMP(3)", "Json": "JSONB", "Decimal": "DECIMAL(65,30)", "Float": "DOUBLE PRECISION",
}

src = open(sys.argv[1]).read()
src = re.sub(r"//.*", "", src)
enums = {m.group(1): m.group(2).split() for m in re.finditer(r"enum (\w+) \{([^}]*)\}", src)}
models = {m.group(1): m.group(2) for m in re.finditer(r"model (\w+) \{([^}]*)\}", src)}

out, fks, idx = [], [], []
for e, vals in enums.items():
    out.append(f'CREATE TYPE "{e}" AS ENUM ({", ".join(repr(v).replace(chr(39), chr(39)) for v in vals)});\n')

for name, body in models.items():
    cols, pk = [], None
    for raw in body.strip().splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("@@"):
            fields = re.search(r"\[([^\]]+)\]", line).group(1).replace(" ", "").split(",")
            q = ", ".join(f'"{f}"' for f in fields)
            if line.startswith("@@id"):
                pk = fields
            elif line.startswith("@@unique"):
                idx.append(f'CREATE UNIQUE INDEX "{name}_{"_".join(fields)}_key" ON "{name}"({q});')
            elif line.startswith("@@index"):
                idx.append(f'CREATE INDEX "{name}_{"_".join(fields)}_idx" ON "{name}"({q});')
            continue
        parts = line.split(None, 2)
        fname, ftype = parts[0], parts[1]
        attrs = parts[2] if len(parts) > 2 else ""
        base = ftype.rstrip("?[]")
        if "@relation" in attrs and "fields:" in attrs:
            m = re.search(r"fields: \[([^\]]+)\], references: \[([^\]]+)\]", attrs)
            od = re.search(r"onDelete: (\w+)", attrs)
            ondel = {"Cascade": "CASCADE", "SetNull": "SET NULL"}.get(od.group(1) if od else "", None)
            local = m.group(1).strip()
            optional = ftype.endswith("?")
            ondel = ondel or ("SET NULL" if optional else "RESTRICT")
            fks.append(f'ALTER TABLE "{name}" ADD CONSTRAINT "{name}_{local}_fkey" FOREIGN KEY ("{local}") '
                       f'REFERENCES "{base}"("{m.group(2).strip()}") ON DELETE {ondel} ON UPDATE CASCADE;')
            continue
        if base in models or ftype.endswith("[]"):
            continue  # back-relation
        if base in enums:
            sqlt = f'"{base}"'
        else:
            sqlt = SCALARS[base]
            d = re.search(r"@db\.Decimal\((\d+), ?(\d+)\)", attrs)
            if d:
                sqlt = f"DECIMAL({d.group(1)},{d.group(2)})"
        col = f'    "{fname}" {sqlt}'
        if "@default(autoincrement())" in attrs:
            col = f'    "{fname}" {"BIGSERIAL" if base == "BigInt" else "SERIAL"}'
        if not ftype.endswith("?"):
            col += " NOT NULL"
        d = re.search(r"@default\(([^()]*(?:\([^)]*\))?)\)", attrs)
        if d and d.group(1) not in ("autoincrement()", "cuid()"):
            v = d.group(1)
            if v == "now()":
                v = "CURRENT_TIMESTAMP"
            elif base in enums:
                v = f"'{v}'"
            elif base in ("Json", "String"):
                v = f"'{v.strip(chr(34))}'"
            elif base == "Decimal":
                pass
            col += f" DEFAULT {v}"
        cols.append(col)
        if "@id" in attrs.split():
            pk = [fname]
        if "@unique" in attrs:
            idx.append(f'CREATE UNIQUE INDEX "{name}_{fname}_key" ON "{name}"("{fname}");')
    cols.append(f'\n    CONSTRAINT "{name}_pkey" PRIMARY KEY ({", ".join(chr(34) + p + chr(34) for p in pk)})')
    out.append(f'CREATE TABLE "{name}" (\n' + ",\n".join(cols) + "\n);\n")

print("-- Generated from schema.prisma (Prisma naming conventions)\n")
print("\n".join(out))
print("\n".join(idx))
print()
print("\n".join(fks))
