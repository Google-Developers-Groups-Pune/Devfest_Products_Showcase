import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import type { Clock } from '../core/clock.js';
import { MemoryImageStore } from './treasure-image.js';

const PREFIX = '/local-images/';

/**
 * Development only, for running without a bucket: images stay in memory and are served by
 * this process on short-lived signed URLs, so browsers can show them. Lost on restart.
 */
export class LocalImageStore extends MemoryImageStore {
  private readonly key = randomBytes(32);

  constructor(
    private readonly time: Clock,
    private readonly baseUrl: string,
  ) {
    super(time);
  }

  override signUrl(path: string, ttlSeconds: number): Promise<string> {
    if (!this.files.has(path)) return Promise.reject(new Error('No such image'));
    const expires = this.time.now().getTime() + ttlSeconds * 1000;
    return Promise.resolve(`${this.baseUrl}${PREFIX}${path}?expires=${expires}&sig=${this.sign(path, expires)}`);
  }

  router(): Router {
    const router = Router();
    router.get(`${PREFIX}*path`, (req, res) => {
      const path = (req.params as unknown as { path: string[] }).path.join('/');
      const expires = Number(req.query.expires);
      const given = Buffer.from(typeof req.query.sig === 'string' ? req.query.sig : '');
      const wanted = Buffer.from(this.sign(path, expires));
      const file = this.files.get(path);
      const valid = given.length === wanted.length && timingSafeEqual(given, wanted) && expires > this.time.now().getTime();
      if (!valid || !file) {
        res.status(404).end();
        return;
      }
      res.type(file.contentType).send(Buffer.from(file.bytes));
    });
    return router;
  }

  private sign(path: string, expires: number): string {
    return createHmac('sha256', this.key).update(`${path}\n${expires}`).digest('base64url');
  }
}
