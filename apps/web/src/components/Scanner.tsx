"use client";
import { Camera } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api, errorText } from "@/lib/api";
import { useToast } from "./overlay";

interface ScanResult {
  kind: "ITEM" | "LOT" | "BATCH" | "PURCHASE_ORDER";
  item?: { id: string; sku: string; name: string };
  lot?: { id: string; lotNumber: string };
  batch?: { id: string; batchNumber: string; workOrderId: string };
  po?: { id: string; number: string };
}

/** Where a scanned code should take the user. */
export function routeFor(r: ScanResult): string {
  switch (r.kind) {
    case "ITEM":
      return `/inventory?q=${encodeURIComponent(r.item!.sku)}`;
    case "LOT":
      return `/inventory?tab=lots&q=${encodeURIComponent(r.lot!.lotNumber)}`;
    case "BATCH":
      return `/work-orders/${r.batch!.workOrderId}?batch=${r.batch!.id}`;
    case "PURCHASE_ORDER":
      return `/purchase-orders/${r.po!.id}`;
  }
}

/**
 * Scan input. Works with USB/Bluetooth "keyboard wedge" scanners (they type + Enter),
 * manual entry, and the device camera via the browser BarcodeDetector API where supported.
 */
export function ScanBox() {
  const [code, setCode] = useState("");
  const [camera, setCamera] = useState(false);
  const router = useRouter();
  const toast = useToast();

  async function lookup(c: string) {
    const v = c.trim();
    if (!v) return;
    try {
      const r = await api.get<ScanResult>(`/master/scan/${encodeURIComponent(v)}`);
      setCode("");
      router.push(routeFor(r));
    } catch (e) {
      toast.error(`No match for “${v}”. ${errorText(e)}`);
    }
  }

  return (
    <>
      <form
        className="flex w-full items-center gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          lookup(code);
        }}
      >
        <input className="input h-8" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Scan or type SKU, barcode, lot, batch or PO" aria-label="Scan code" />
        <button type="button" className="btn-ghost btn-sm" onClick={() => setCamera(true)} aria-label="Scan with camera" title="Scan with camera">
          <Camera className="h-4 w-4" />
        </button>
      </form>
      {camera && (
        <CameraScanner
          onClose={() => setCamera(false)}
          onCode={(c) => {
            setCamera(false);
            lookup(c);
          }}
        />
      )}
    </>
  );
}

type Detector = { detect(src: HTMLVideoElement): Promise<{ rawValue: string }[]> };

function CameraScanner({ onClose, onCode }: { onClose: () => void; onCode: (c: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [msg, setMsg] = useState("Starting camera…");
  useEffect(() => {
    const W = window as unknown as { BarcodeDetector?: new (o: object) => Detector };
    if (!W.BarcodeDetector) {
      setMsg("This browser has no built-in barcode detector. Use a handheld scanner or type the code.");
      return;
    }
    let stream: MediaStream | null = null;
    let stop = false;
    const detector = new W.BarcodeDetector({ formats: ["qr_code", "ean_13", "code_128", "code_39", "data_matrix"] });
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" } })
      .then(async (s) => {
        stream = s;
        if (!video.current) return;
        video.current.srcObject = s;
        await video.current.play();
        setMsg("Point the camera at a barcode or QR code");
        while (!stop) {
          const found = await detector.detect(video.current).catch(() => []);
          if (found[0]?.rawValue) return onCode(found[0].rawValue);
          await new Promise((r) => setTimeout(r, 250));
        }
      })
      .catch(() => setMsg("Camera permission was denied. Allow camera access or type the code."));
    return () => {
      stop = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [onCode]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-graphite-950/70 p-4" onClick={onClose}>
      <div className="w-full max-w-md rounded-lg bg-surface-raised p-4" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Camera scanner">
        <video ref={video} className="aspect-video w-full rounded bg-graphite-950" muted playsInline />
        <p className="mt-2 text-[13px] text-ink-soft">{msg}</p>
        <div className="mt-3 flex justify-end">
          <button className="btn-secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
