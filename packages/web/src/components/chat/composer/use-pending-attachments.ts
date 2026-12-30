import { useCallback, useRef, useState } from "react";
import type { RefObject } from "react";
import { MAX_MESSAGE_UPLOAD_BYTES } from "@rome/api-types/uploads";
import { randomUUID } from "@/lib/random-uuid";
import { holdReload, useHoldReload } from "@/lib/reload-holds";
import type { PendingUpload } from "@/lib/chat-types";

const NO_UPLOADS: PendingUpload[] = [];

/** Whether `uploads` add up to more than one message carries; such a tray does not send. */
export function uploadsTooLarge(uploads: Pick<PendingUpload, "file">[]): boolean {
  return uploads.reduce((sum, upload) => sum + upload.file.size, 0) > MAX_MESSAGE_UPLOAD_BYTES;
}

/** What a send that carries attachments reports back while it uploads. */
export interface AttachmentUploadControls {
  /** A fraction from 0 to 1, or `null` when the browser cannot size the body. */
  onUploadProgress: (progress: number | null) => void;
  /** Aborted when the guardian cancels the upload. */
  signal: AbortSignal;
}

export interface PendingAttachments {
  /** The attachments waiting to go out with the next message. */
  uploads: PendingUpload[];
  /** True while a send carrying attachments is uploading. */
  inFlight: boolean;
  /** The upload's progress from 0 to 1, `null` when unknown. Only meaningful while `inFlight`. */
  progress: number | null;
  /**
   * Turns true in the same event that starts the upload, before React commits
   * `inFlight`, so a second keypress in that event is already refused.
   */
  inFlightRef: RefObject<boolean>;
  /** Adds files to the tray. Ignored while an upload is in flight. */
  add: (files: File[]) => void;
  /** Removes one attachment. Ignored while an upload is in flight. */
  remove: (id: string) => void;
  /** Replaces the whole tray, as a send's clear and its restore on failure do. */
  set: (uploads: PendingUpload[]) => void;
  /** Removes the attachments that went out, keeping any added since. */
  removeSent: (sent: PendingUpload[]) => void;
  /**
   * Runs one send. When `uploads` is not empty, the tray is in flight until
   * `send` settles, `progress` follows its reports and `cancel` aborts its
   * signal. A send without attachments leaves every field untouched, unless
   * `carriesFiles` says it brings files of its own.
   */
  track: (
    uploads: PendingUpload[],
    send: (controls: AttachmentUploadControls) => void | Promise<void>,
    carriesFiles?: boolean,
  ) => Promise<void>;
  /** Aborts the upload in flight, if any. */
  cancel: () => void;
}

/**
 * The attachments a chat composer holds for its next message, with upload
 * progress and cancel. The tray starts with `initial`, as a saved draft's.
 */
export function usePendingAttachments(initial: PendingUpload[] = NO_UPLOADS): PendingAttachments {
  const [uploads, setUploads] = useState<PendingUpload[]>(initial);
  const [inFlight, setInFlight] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const inFlightRef = useRef(false);
  // Live for exactly one upload; `cancel` aborts through it.
  const abortRef = useRef<AbortController | null>(null);
  // A newer Rome does not reload the page over attachments not sent yet, while
  // the field is here. Past it, the draft holds off the files storage cannot keep.
  useHoldReload(uploads.length > 0);

  // The visible file picker is disabled during an upload, but paste and the
  // parent drop zones enter here directly. Refusing them keeps every file in
  // the tray part of the request whose progress the tray shows.
  const add = useCallback((files: File[]) => {
    if (files.length === 0 || inFlightRef.current) return;
    setUploads((prev) => [...prev, ...files.map((file) => ({ id: randomUUID(), file }))]);
  }, []);

  const remove = useCallback((id: string) => {
    if (inFlightRef.current) return;
    setUploads((prev) => prev.filter((upload) => upload.id !== id));
  }, []);

  const removeSent = useCallback((sent: PendingUpload[]) => {
    const sentIds = new Set(sent.map((upload) => upload.id));
    setUploads((current) => current.filter((upload) => !sentIds.has(upload.id)));
  }, []);

  const track = useCallback(
    async (
      sending: PendingUpload[],
      send: (controls: AttachmentUploadControls) => void | Promise<void>,
      carriesFiles = false,
    ) => {
      const tracksUpload = carriesFiles || sending.length > 0;
      const controller = new AbortController();
      // Every send holds reloads off, past the field too: a send goes on when
      // the guardian leaves the chat, and a reload would cut it off.
      const release = holdReload();
      if (tracksUpload) {
        inFlightRef.current = true;
        abortRef.current = controller;
        setInFlight(true);
        setProgress(0);
      }
      try {
        await send({
          onUploadProgress: (next) => {
            if (!tracksUpload) return;
            setProgress(next === null ? null : Math.max(0, Math.min(1, next)));
          },
          signal: controller.signal,
        });
      } finally {
        release();
        if (tracksUpload) {
          inFlightRef.current = false;
          abortRef.current = null;
          setInFlight(false);
          setProgress(null);
        }
      }
    },
    [],
  );

  const cancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  return {
    uploads,
    inFlight,
    progress,
    inFlightRef,
    add,
    remove,
    set: setUploads,
    removeSent,
    track,
    cancel,
  };
}
