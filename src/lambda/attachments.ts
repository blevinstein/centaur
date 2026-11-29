import { PutObjectCommand, paginateListObjectsV2, S3Client } from "@aws-sdk/client-s3";
import type { Attachment, Message } from "chat";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

const hasPdfHeader = (body: Buffer) => body.subarray(0, 5).toString("latin1") === "%PDF-";

interface StoredType {
  extension: string;
  /** Present for types whose bytes are checked and whose file name must carry the extension. */
  hasValidContent?: (body: Buffer) => boolean;
}

const STORED_TYPES: Record<string, StoredType> = {
  "image/jpeg": { extension: "jpg" },
  "image/png": { extension: "png" },
  "image/gif": { extension: "gif" },
  "image/webp": { extension: "webp" },
  "application/pdf": { extension: "pdf", hasValidContent: hasPdfHeader },
};

const safeSegment = (value: string) => value.replaceAll(/[^A-Za-z0-9._-]/g, "_");

export const attachmentPrefix = (bot: string, threadId: string) =>
  `attachments/${safeSegment(bot)}/${safeSegment(threadId)}/`;

const messageStem = (messageId: string) => `${safeSegment(messageId)}~`;

export interface ObjectStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export function createS3ObjectStore(bucket: string, client = new S3Client({})): ObjectStore {
  return {
    async put(key, body, contentType) {
      await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }),
      );
    },
    async list(prefix) {
      const keys: string[] = [];
      for await (const page of paginateListObjectsV2(
        { client },
        { Bucket: bucket, Prefix: prefix },
      )) {
        for (const { Key } of page.Contents ?? []) if (Key) keys.push(Key);
      }
      return keys;
    },
  };
}

const OVERSIZE_MARKER = ".oversize.";
const MAX_MARKER_NAME_LENGTH = 100;

const oversizeKey = (prefix: string, messageId: string, index: number, name: string | undefined) =>
  `${prefix}${messageStem(messageId)}${index}${OVERSIZE_MARKER}${safeSegment(name ?? "file").slice(0, MAX_MARKER_NAME_LENGTH)}`;

/**
 * Splits keys returned by `save` and `forThread` into stored files and the notes for files that
 * were skipped as too large. A skipped file leaves an empty marker object so the note survives
 * after the message is dispatched.
 */
export function splitAttachmentKeys(keys: string[]): { files: string[]; notes: string[] } {
  const files: string[] = [];
  const notes: string[] = [];
  for (const key of keys) {
    const at = key.lastIndexOf(OVERSIZE_MARKER);
    if (at < 0) files.push(key);
    else
      notes.push(`[attachment too large, not stored: ${key.slice(at + OVERSIZE_MARKER.length)}]`);
  }
  return { files, notes };
}

export interface AttachmentStore {
  /**
   * Copies a message's images and PDFs into the object store and returns their keys, plus the
   * marker keys of files over the size limit (see `splitAttachmentKeys`).
   */
  save(bot: string, message: Message): Promise<string[]>;
  /** Returns, for a thread, a lookup from message ID to the keys `save` returned for that message. */
  forThread(bot: string, threadId: string): Promise<(messageId: string) => string[]>;
}

const storedMimeType = (attachment: Attachment) =>
  attachment.mimeType ?? (attachment.type === "image" ? "image/jpeg" : undefined);

const nameHasExtension = (attachment: Attachment, extension: string) =>
  attachment.name === undefined || attachment.name.toLowerCase().endsWith(`.${extension}`);

const isOversize = (bytes: number) => bytes > MAX_ATTACHMENT_BYTES;

async function readBytes(attachment: Attachment): Promise<Buffer> {
  const data = attachment.data ?? (await attachment.fetchData?.());
  if (data === undefined) throw new Error("attachment has no data");
  if (Buffer.isBuffer(data)) return data;
  return Buffer.from(data instanceof Blob ? await data.arrayBuffer() : data);
}

export function createAttachmentStore(objects: ObjectStore): AttachmentStore {
  return {
    async save(bot, message) {
      const candidates = message.attachments.flatMap((attachment) => {
        const mimeType = storedMimeType(attachment);
        const type = mimeType ? STORED_TYPES[mimeType] : undefined;
        const nameFits = !type?.hasValidContent || nameHasExtension(attachment, type.extension);
        return mimeType && type && nameFits ? [{ attachment, mimeType, type }] : [];
      });
      const prefix = attachmentPrefix(bot, message.threadId);
      const keys = await Promise.all(
        candidates.map(async ({ attachment, mimeType, type }, index) => {
          const skip = async () => {
            const key = oversizeKey(prefix, message.id, index, attachment.name);
            await objects.put(key, Buffer.alloc(0), "application/octet-stream");
            return key;
          };
          if (isOversize(attachment.size ?? 0)) return skip();
          const body = await readBytes(attachment);
          if (isOversize(body.length)) return skip();
          if (type.hasValidContent?.(body) === false) return undefined;
          const key = `${prefix}${messageStem(message.id)}${index}.${type.extension}`;
          await objects.put(key, body, mimeType);
          return key;
        }),
      );
      return keys.filter((key) => key !== undefined);
    },
    async forThread(bot, threadId) {
      const prefix = attachmentPrefix(bot, threadId);
      const keys = (await objects.list(prefix)).sort();
      return (messageId) =>
        keys.filter((key) => key.slice(prefix.length).startsWith(messageStem(messageId)));
    },
  };
}
