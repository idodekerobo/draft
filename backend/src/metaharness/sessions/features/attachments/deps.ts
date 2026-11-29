import { serviceClient } from "../../../../db/client";
import { storageAttachmentStore, type AttachmentStore } from "./store";

/** What the attachment routes reach out to. Tests replace `store`. */
export const attachmentDeps: { store: AttachmentStore } = { store: storageAttachmentStore(serviceClient) };
