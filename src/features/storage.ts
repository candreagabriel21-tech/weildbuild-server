// WeildBuild server, feature: storage download.
//   GET /api/storage/download?bucket=weildbuild&key=items/faces/FACE-1.png
// Streams a file from the computer's storage (or the local folder). Item images are cached
// in memory after the first fetch because they never change.

import { Router, type Request, type Response } from "express";
import { asyncHandler, qp } from "../core/http";
import { errors } from "../core/errors";
import { assertBucket, safeKey } from "../bridge/storage";
import type { Services } from "../services";

const CACHE_TTL_MS = 6 * 3600_000;
const CACHE_MAX = 500;
const assetCache = new Map<string, { at: number; body: Buffer; contentType: string }>();

export function storageRouter(services: Services): Router {
  const router = Router();

  router.get(
    "/download",
    asyncHandler(async (req: Request, res: Response) => {
      const bucketName = qp(req, "bucket");
      const key = qp(req, "key");
      if (!bucketName || !key) throw errors.badRequest("bucket and key are required");
      const bucket = assertBucket(bucketName);
      const safe = safeKey(key);
      const cacheable = bucket === "weildbuild" && safe.startsWith("items/");
      const hit = cacheable ? assetCache.get(safe) : undefined;
      let file = hit && Date.now() - hit.at < CACHE_TTL_MS ? hit : null;
      if (!file) {
        const got = await services.storage.get(bucket, safe);
        if (!got) throw errors.notFound("File not found");
        file = { at: Date.now(), body: got.body, contentType: got.contentType };
        if (cacheable && got.body.length < 2_000_000) {
          if (assetCache.size >= CACHE_MAX) assetCache.delete(assetCache.keys().next().value as string);
          assetCache.set(safe, file);
        }
      }
      res.setHeader("Content-Type", file.contentType);
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.end(file.body);
    })
  );

  return router;
}
