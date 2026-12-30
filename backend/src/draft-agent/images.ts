import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { DEFAULT_IMAGE_LIMITS, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { attachmentDeps } from "../metaharness/sessions/features/attachments/deps";
import { loadAttachmentsByInput } from "../metaharness/sessions/features/attachments/load";
import { ATTACHMENT_DOWNLOAD_TTL_SECONDS } from "../metaharness/sessions/features/attachments/store";
import type { EmbeddedImage } from "./adapter";

export interface MessageImages {
  images: EmbeddedImage[];
  /** Names of files that could not be turned into an image the model takes. */
  unreadable: string[];
}

let processor: Promise<ImageProcessor> | undefined;

/** The images of one Home message, resized to what the model takes. A failed download throws, so delivery is tried again. */
export async function loadMessageImages(workspaceId: string, sessionId: string, inputId: string, fetchImpl: typeof fetch = fetch): Promise<MessageImages> {
  const rows = (await loadAttachmentsByInput(workspaceId, sessionId, [inputId])).get(inputId) ?? [];
  const result: MessageImages = { images: [], unreadable: [] };
  // One at a time: a message can hold several large files.
  for (const row of rows) {
    const response = await fetchImpl(await attachmentDeps.store.downloadUrl(row.storage_path, ATTACHMENT_DOWNLOAD_TTL_SECONDS));
    if (!response.ok) throw new Error(`attachment download failed: ${response.status}`);
    processor ??= createNodePhotonImages();
    const image = await (await processor).prepare(new Uint8Array(await response.arrayBuffer()), row.mime ?? "", DEFAULT_IMAGE_LIMITS);
    if (image) result.images.push({ type: "image", data: image.data, mimeType: image.mimeType });
    else result.unreadable.push(row.name);
  }
  return result;
}
