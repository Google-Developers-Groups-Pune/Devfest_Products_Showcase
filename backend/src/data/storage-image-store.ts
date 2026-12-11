import { getStorage } from 'firebase-admin/storage';
import type { EventFileStore } from '../services/event-close.js';
import type { ImageStore } from '../services/treasure-image.js';
import { paths } from './paths.js';

/**
 * The private Cloud Storage bucket (BE-35). Call after `createFirestore`, which starts the
 * Firebase app. Signing needs a service account (Token Creator on itself on Cloud Run).
 */
export function storageImageStore(bucketName: string): ImageStore & EventFileStore {
  const bucket = getStorage().bucket(bucketName);
  const prefix = (eventId: string) => `${paths.event(eventId)}/`;
  return {
    async save(path, bytes, contentType) {
      await bucket.file(path).save(Buffer.from(bytes), { contentType, resumable: false });
    },
    async signUrl(path, ttlSeconds) {
      const [url] = await bucket.file(path).getSignedUrl({ version: 'v4', action: 'read', expires: Date.now() + ttlSeconds * 1000 });
      return url;
    },
    async deleteAll(eventId) {
      await bucket.deleteFiles({ prefix: prefix(eventId) });
    },
    async countRemaining(eventId) {
      const [files] = await bucket.getFiles({ prefix: prefix(eventId) });
      return files.length;
    },
  };
}
