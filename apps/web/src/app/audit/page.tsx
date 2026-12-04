"use client";
import { useState } from "react";
import { DataTable } from "@/components/DataTable";
import { PageHeader } from "@/components/ui";
import { dateTime, humanize } from "@/lib/format";
import { useList } from "@/lib/hooks";

interface Entry { id: string; action: string; entityType: string; entityId: string; before: unknown; after: unknown; requestId: string | null; createdAt: string; user: { name: string; role: string } | null }

export default function AuditPage() {
  const [action, setAction] = useState("");
  const list = useList<Entry>("/audit", { action });
  return (
    <>
      <PageHeader title="Audit trail" description="Append-only record of approvals, stock adjustments, workflow transitions and sign-ins. Entries cannot be edited or deleted." />
      <DataTable
        {...list.tableProps}
        search={undefined}
        sort={undefined}
        dense
        rowKey={(r) => r.id}
        toolbar={
          <select aria-label="Action" className="input h-9 w-52" value={action} onChange={(e) => setAction(e.target.value)}>
            <option value="">All actions</option>
            {["po.", "receipt.", "stock.", "wo.", "quality.", "dispatch.", "bom.", "auth.", "user.", "import."].map((a) => <option key={a} value={a}>{humanize(a.replace(".", ""))}</option>)}
          </select>
        }
        columns={[
          { key: "at", header: "When", render: (r) => dateTime(r.createdAt) },
          { key: "who", header: "Who", render: (r) => r.user ? <>{r.user.name}<div className="text-[11.5px] text-ink-faint">{humanize(r.user.role)}</div></> : <span className="text-ink-faint">system</span> },
          { key: "action", header: "Action", render: (r) => <span className="font-medium">{r.action}</span> },
          { key: "entity", header: "Record", render: (r) => <span className="text-[12.5px]">{r.entityType} {r.entityId.slice(-8)}</span> },
          { key: "change", header: "Change", render: (r) => <code className="line-clamp-2 max-w-[56ch] break-all text-[11.5px] text-ink-soft">{r.before ? `${JSON.stringify(r.before)} → ` : ""}{JSON.stringify(r.after ?? {})}</code> },
          { key: "req", header: "Request", render: (r) => <span className="text-[11.5px] text-ink-faint">{r.requestId?.slice(0, 8)}</span> },
        ]}
      />
    </>
  );
}
