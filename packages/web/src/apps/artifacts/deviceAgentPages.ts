import type { ArtifactViewerData } from "@botiverse/raft-shared";
import { artifactSource } from "./artifactSource";

// Only the deployment can approve an immutable revision. No author-controlled
// filename, title, version note or URL can add a grant. Unset means deny all.
const approved = new Set<string>(
  (import.meta.env.VITE_SERIAL_ARTIFACT_REVISIONS ?? "").split(",")
    .map((key: string) => key.trim())
    .filter((key: string) => /^pt_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}@[1-9]\d*$/.test(key)),
);
export const DEVICE_ENTRY_PATH = "debug.html";
export const DEVICE_ENTRY_MAX_BYTES = 81920;

export function isDeviceEntry(data: ArtifactViewerData) {
  const { card, files } = data;
  return (
    card.kind === "html" &&
    !card.fromAnotherServer &&
    card.home.kind === "conversation" &&
    Number.isSafeInteger(card.version) &&
    approved.has(`${card.id}@${card.version}`) &&
    files.filter((file) => file.entry).length === 1 &&
    files.some(
      (file) =>
        file.entry &&
        file.path === DEVICE_ENTRY_PATH &&
        file.kind === "html" &&
        file.sizeBytes > 0 &&
        file.sizeBytes <= DEVICE_ENTRY_MAX_BYTES,
    )
  );
}

export async function readDeviceEntry(data: ArtifactViewerData) {
  const { card } = data;
  const entry = DEVICE_ENTRY_PATH;
  if (!isDeviceEntry(data)) throw new Error("unsupported");
  const blob = await artifactSource().readBytes({
    id: card.id,
    version: card.version,
    path: entry,
  });
  if (!blob.size || blob.size > DEVICE_ENTRY_MAX_BYTES) {
    throw new Error("unsupported");
  }
  const html = await blob.text();
  const key = new TextEncoder().encode(
    `device-origin/v1/${card.id}/${card.version}`,
  );
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  const hex = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
  const instance = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  return { instance, html };
}
