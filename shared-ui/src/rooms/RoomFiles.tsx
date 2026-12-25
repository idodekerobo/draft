"use client";

import { MAX_FILES_PER_ROOM_MESSAGE, MAX_ROOM_FILE_BYTES, roomFileExtensionAllowed, roomFileKind, shortOf, type RoomFile } from "draft-core/rooms";
import { useCallback, useState } from "react";
import { Skeleton } from "../loading/Skeleton";
import { toast } from "../toast";
import { useFileUrls } from "./file-urls";
import type { RoomsApi } from "./types";

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

function Unavailable({ name, onRetry }: { name: string; onRetry: () => void }) {
  return (
    <span className="ui-room-file ui-room-file--failed">
      Could not load {name}. <button type="button" className="ui-link" onClick={onRetry}>Retry</button>
    </span>
  );
}

function ShortCard({ file, api, workspaceId }: { file: RoomFile; api: RoomsApi; workspaceId: string }) {
  const short = shortOf(file);
  const { data, isError, refetch } = useFileUrls(api, workspaceId, file.id);
  return (
    <figure className={`ui-room-video${short ? " ui-room-video--short" : ""}`}>
      {isError ? <Unavailable name={file.name} onRetry={() => void refetch()} /> : data ? (
        <video src={data.url} poster={data.coverUrl} controls playsInline preload={data.coverUrl ? "none" : "metadata"} aria-label={short?.title ?? file.name} />
      ) : <Skeleton height={short ? 480 : 240} />}
      {short && (
        <figcaption>
          <strong>{short.title}</strong>
          <p>{short.summary}</p>
          <details>
            <summary>{short.sources.length === 1 ? "1 source" : `${short.sources.length} sources`}</summary>
            <ul>{short.sources.map((source) => <li key={source.id}>{source.title}</li>)}</ul>
          </details>
        </figcaption>
      )}
    </figure>
  );
}

function ImageFile({ file, api, workspaceId }: { file: RoomFile; api: RoomsApi; workspaceId: string }) {
  const { data, isError, refetch } = useFileUrls(api, workspaceId, file.id);
  if (isError) return <Unavailable name={file.name} onRetry={() => void refetch()} />;
  return (
    <span className="ui-room-image">
      {data ? <a href={data.url} target="_blank" rel="noreferrer"><img src={data.url} alt={file.name} loading="lazy" /></a> : <Skeleton height={220} />}
    </span>
  );
}

function OtherFile({ file, api, workspaceId }: { file: RoomFile; api: RoomsApi; workspaceId: string }) {
  const { data, isError, refetch } = useFileUrls(api, workspaceId, file.id);
  if (isError) return <Unavailable name={file.name} onRetry={() => void refetch()} />;
  return <a className="ui-room-file" href={data?.downloadUrl} aria-disabled={!data}><span>{file.name}</span><span className="ui-muted">{size(file.sizeBytes)}</span></a>;
}

export function RoomFiles({ files, api, workspaceId }: { files: RoomFile[]; api: RoomsApi; workspaceId: string }) {
  if (!files.length) return null;
  return (
    <div className="ui-room-files">
      {files.map((file) => {
        const kind = roomFileKind(file.mime);
        const View = kind === "video" ? ShortCard : kind === "image" ? ImageFile : OtherFile;
        return <View key={file.id} file={file} api={api} workspaceId={workspaceId} />;
      })}
    </div>
  );
}

export interface UploadItem {
  key: string;
  file: File;
  status: "uploading" | "ready" | "failed";
  uploaded: RoomFile | null;
}

const UPLOAD_ERRORS: Record<string, string> = { unsupported_type: "That file type is not supported.", file_too_large: "Files can be up to 50 MB." };

/** The files being added to one message. They upload at once, so sending does not wait for them. */
export function useRoomUploads(api: RoomsApi, roomId: string) {
  const [items, setItems] = useState<UploadItem[]>([]);
  const change = (key: string, next: Partial<UploadItem>) => setItems((held) => held.map((item) => (item.key === key ? { ...item, ...next } : item)));

  const start = useCallback(async (key: string, file: File) => {
    change(key, { status: "uploading" });
    try {
      change(key, { status: "ready", uploaded: await api.upload(roomId, file) });
    } catch (error) {
      change(key, { status: "failed" });
      toast.error(UPLOAD_ERRORS[error instanceof Error ? error.message : ""] ?? `Could not upload ${file.name}.`);
    }
  }, [api, roomId]);

  const add = useCallback((files: Iterable<File>) => {
    const picked = [...files];
    if (items.length + picked.length > MAX_FILES_PER_ROOM_MESSAGE) { toast.error(`You can add up to ${MAX_FILES_PER_ROOM_MESSAGE} files to a message.`); return; }
    for (const file of picked) {
      if (!roomFileExtensionAllowed(file.name)) { toast.error(`${file.name}: ${UPLOAD_ERRORS.unsupported_type}`); continue; }
      if (file.size > MAX_ROOM_FILE_BYTES) { toast.error(`${file.name}: ${UPLOAD_ERRORS.file_too_large}`); continue; }
      const key = crypto.randomUUID();
      setItems((held) => [...held, { key, file, status: "uploading", uploaded: null }]);
      void start(key, file);
    }
  }, [items.length, start]);

  return {
    items, add,
    retry: (item: UploadItem) => void start(item.key, item.file),
    remove: (key: string) => setItems((held) => held.filter((item) => item.key !== key)),
    clear: () => setItems([]),
  };
}
