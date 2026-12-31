// WeildBuild server, feature: reports (bug reports / player reports from players).
//   POST /api/reports   { type: bug|player|game|moderation, targetType, targetId, content, attachmentB64? }

import { Router, type Request, type Response } from "express";
import crypto from "crypto";
import { z } from "zod";
import { asyncHandler, parseBody, requireAllowedOrigin } from "../core/http";
import { rateLimit } from "../core/rateLimit";
import { attachAuth, requireAuth } from "../core/auth";
import { cleanText } from "../shared/safety";
import type { Services } from "../services";

const schema = z.object({
  type: z.enum(["bug", "player", "game", "moderation"]),
  targetType: z.enum(["user", "game", "other"]).default("other"),
  targetId: z.string().max(64).default(""),
  content: z.string().min(1).max(2000),
  attachmentB64: z.string().max(4_000_000).optional(),
});

export function reportsRouter(services: Services): Router {
  const router = Router();
  router.use(attachAuth(services));

  router.post(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      requireAllowedOrigin(req);
      const username = requireAuth(req, res);
      if (!username) return;
      rateLimit("report", username);
      const body = parseBody(schema, req.body);
      const id = crypto.randomBytes(6).toString("hex");
      let attachmentKey: string | null = null;
      if (body.attachmentB64) {
        const bytes = Buffer.from(body.attachmentB64, "base64");
        const ext = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? "png" : bytes[0] === 0xff && bytes[1] === 0xd8 ? "jpg" : null;
        if (ext) {
          attachmentKey = `reports/${id}/attachment.${ext}`;
          await services.storage.put("weildbuild-reports", attachmentKey, bytes, ext === "png" ? "image/png" : "image/jpeg");
        }
      }
      await services.db.query(
        "INSERT INTO reports (id, type, reporter, target_type, target_id, content, attachment_key, status) VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')",
        [id, body.type, username, body.targetType, cleanText(body.targetId, 64), cleanText(body.content, 2000), attachmentKey]
      );
      res.status(201).json({ success: true, id });
    })
  );

  return router;
}
