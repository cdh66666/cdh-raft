import {
  getChannelBillingReadOnly,
  isChannelReadOnlyByQuota,
} from "../services/planService";
import { randomUUID } from "node:crypto";
import { Router, type Router as ExpressRouter } from "express";
import { sql } from "drizzle-orm";
import { getDb } from "../db/index";

// A channel, creator and revision are immutable. Origin identity changes on each publish.
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const devicePages: ExpressRouter = Router();
devicePages.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});
function visible(server: string, user: string) {
  return sql`SELECT c.id,c.name FROM channels c
    JOIN channel_humans h ON c.id=h.channel_id
    JOIN server_members sm ON sm.server_id=c.server_id AND sm.user_id=h.user_id
    WHERE c.server_id=${server} AND h.user_id=${user} AND sm.role IN ('member','admin','owner')
    AND c.type IN ('channel','private') AND c.archived_at IS NULL AND c.deleted_at IS NULL`;
}
const fields = sql`p.page_id AS id, p.revision, p.instance_id AS instance, p.channel_id AS channel,
  p.title, p.published_at AS published, c.name AS room, u.name AS author`;
devicePages.get("/", async (req, res) => {
  const user = req.userId!,
    scope = visible(req.serverId!, user);
  const rooms = await getDb().execute(sql`${scope} ORDER BY c.name`);
  const pages = await getDb()
    .execute(sql`WITH rooms AS (${scope}) SELECT * FROM (
    SELECT DISTINCT ON (p.page_id) ${fields} FROM device_page_versions p
    JOIN rooms c ON p.channel_id=c.id JOIN users u ON p.author_id=u.id
    ORDER BY p.page_id,p.revision DESC) latest ORDER BY published DESC LIMIT 100`);
  res.json({ rooms: rooms.rows, pages: pages.rows });
});
devicePages.get("/:id/:rev", async (req, res) => {
  const { id, rev } = req.params;
  if (!uuid.test(id) || !/^\d{1,9}$/.test(rev)) {
    res.sendStatus(400);
    return;
  }
  const result = await getDb()
    .execute(sql`WITH rooms AS (${visible(req.serverId!, req.userId!)})
    SELECT ${fields},p.html,p.author_id=${req.userId!} AS editable FROM device_page_versions p
    JOIN rooms c ON p.channel_id=c.id JOIN users u ON p.author_id=u.id
    WHERE p.page_id=${id} AND p.revision=${Number(rev)}`);
  if (!result.rows.length) {
    res.sendStatus(404);
    return;
  }
  res.json(result.rows[0]);
});
devicePages.post("/", async (req, res) => {
  const { id, base, channel, title, html } = req.body ?? {};
  if (
    typeof channel !== "string" ||
    !uuid.test(channel) ||
    typeof title !== "string" ||
    !title.trim() ||
    title.length > 80 ||
    typeof html !== "string" ||
    !html.trim() ||
    Buffer.byteLength(html) > 81920 ||
    (id !== undefined &&
      (typeof id !== "string" ||
        !uuid.test(id) ||
        !Number.isSafeInteger(base) ||
        base < 1 ||
        base > 999999998))
  ) {
    res.sendStatus(400);
    return;
  }
  const user = req.userId!,
    page = id ?? randomUUID(),
    revision = id ? base + 1 : 1;
  const allowed = await getDb().execute(
    sql`SELECT 1 FROM (${visible(req.serverId!, user)}) r WHERE r.id=${channel}`,
  );
  if (!allowed.rows.length) {
    res.sendStatus(404);
    return;
  }
  if (
    (await getChannelBillingReadOnly(channel, req.serverId!)) ||
    (await isChannelReadOnlyByQuota(channel, req.serverId!))
  ) {
    res.sendStatus(403);
    return;
  }
  const created = await getDb()
    .execute(sql`WITH rooms AS (${visible(req.serverId!, user)})
    INSERT INTO device_page_versions(page_id,revision,instance_id,channel_id,author_id,title,html)
    SELECT ${page},${revision},${randomUUID()},c.id,${user},${title.trim()},${html} FROM rooms c
    WHERE c.id=${channel} ${
      id
        ? sql`AND EXISTS (SELECT 1 FROM device_page_versions p
      WHERE p.page_id=${page} AND p.channel_id=c.id AND p.author_id=${user} AND p.revision=${base})`
        : sql``
    }
    ON CONFLICT (page_id,revision) DO NOTHING RETURNING page_id AS id,revision`);
  if (!created.rows.length) {
    res.sendStatus(409);
    return;
  }
  res.status(201).json(created.rows[0]);
});
