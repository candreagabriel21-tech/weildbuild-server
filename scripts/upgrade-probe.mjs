// Reports whether the INSTALLED Prisma client (node_modules/.prisma)
// knows the current notification fields. Run by
// scripts/test-bridge-upgrade.mjs; prints ONE word:
//
//   STALE   the client was generated from an older schema - writes
//           carrying the new fields fail with "Unknown argument
//           gameId" (the 2026-12-30 outage)
//   FRESH   the client knows the current schema
//
// This reads the client's own model metadata (Prisma.dmmf) - the exact
// data the query engine validates against - so no database and no
// network are needed.
const { Prisma } = await import("@prisma/client");
const model = Prisma.dmmf.datamodel.models.find((m) => m.name === "Notification");
const fields = new Set((model?.fields || []).map((f) => f.name));
console.log(fields.has("gameId") && fields.has("instanceId") ? "FRESH" : "STALE");
