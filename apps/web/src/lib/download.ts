import { api, errorText } from "./api";

export async function downloadCsv(entity: string, toastError: (m: string) => void) {
  try {
    const t = await api.text(`/integrations/export/${entity}`);
    const url = URL.createObjectURL(new Blob([t], { type: "text/csv" }));
    Object.assign(document.createElement("a"), { href: url, download: `${entity}.csv` }).click();
  } catch (e) {
    toastError(errorText(e));
  }
}


export function downloadText(name: string, text: string, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  Object.assign(document.createElement("a"), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
