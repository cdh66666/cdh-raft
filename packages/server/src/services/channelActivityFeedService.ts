import { sql } from "drizzle-orm";
import { getDb } from "../db/index";

export type ChannelActivityFeedSender = {
  id: string;
  name: string;
  displayName: string | null;
  type: "user" | "agent" | "external_projection";
  avatarUrl: string | null;
};

export type ChannelActivityFeedItem = {
  messageId: string;
  seq: number;
  createdAt: string;
  channelId: string;
  channelName: string;
  channelDisplayName: string;
  channelType: "channel" | "private" | "joint" | "dm" | "thread" | "task";
  parentChannelId: string | null;
  parentMessageId: string | null;
  parentMessagePreview: string | null;
  taskId: string | null;
  taskNumber: number | null;
  taskTitle: string | null;
  sender: ChannelActivityFeedSender;
  contentPreview: string;
  attachmentCount: number;
  isUnread: boolean;
};

export type ChannelActivityFeedResult = {
  items: ChannelActivityFeedItem[];
  hasMore: boolean;
  nextBeforeSeq: number | null;
};

export type ChannelActivityFeedOptions = {
  serverId: string;
  userId: string;
  channelId?: string;
  beforeSeq?: number;
  limit?: number;
  includeTasks?: boolean;
  includeSystem?: boolean;
  historyCutoff?: Date | null;
};

function rowsOf<T = Record<string, unknown>>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && "rows" in result && Array.isArray((result as { rows: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function makePreview(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, maxChars - 1).trimEnd() + "…";
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return new Date(String(value ?? "")).toISOString();
}

/**
 * Resolve DM display names for DM channel IDs appearing on the returned page (<= 50).
 */
async function resolveDmDisplayNames(
  userId: string,
  dmChannelIds: string[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (dmChannelIds.length === 0) return result;
  const db = getDb();
  const idList = sql.join(dmChannelIds.map((id) => sql`${id}::uuid`), sql`, `);

  const humanPeerRows = rowsOf<{ channel_id: string; display_name: string | null; name: string }>(
    await db.execute(sql`
      SELECT ch.channel_id, u.display_name, u.name
      FROM channel_humans ch
      JOIN users u ON u.id = ch.user_id
      WHERE ch.channel_id IN (${idList})
        AND ch.user_id <> ${userId}::uuid
    `),
  );
  for (const row of humanPeerRows) {
    if (!result.has(row.channel_id)) {
      result.set(row.channel_id, row.display_name || row.name);
    }
  }

  const remaining = dmChannelIds.filter((id) => !result.has(id));
  if (remaining.length > 0) {
    const remList = sql.join(remaining.map((id) => sql`${id}::uuid`), sql`, `);
    const agentPeerRows = rowsOf<{ channel_id: string; display_name: string | null; name: string }>(
      await db.execute(sql`
        SELECT ca.channel_id, a.display_name, a.name
        FROM channel_agents ca
        JOIN agents a ON a.id = ca.agent_id
        WHERE ca.channel_id IN (${remList})
      `),
    );
    for (const row of agentPeerRows) {
      if (!result.has(row.channel_id)) {
        result.set(row.channel_id, row.display_name || row.name);
      }
    }
  }
  return result;
}

/**
 * Per-message activity feed backed directly by PostgreSQL indexed CTE reads.
 * Returns null if a specific channelId was requested and is missing or inaccessible.
 */
export async function getChannelActivityFeed(
  opts: ChannelActivityFeedOptions,
): Promise<ChannelActivityFeedResult | null> {
  const db = getDb();
  const limit = Math.max(1, Math.min(opts.limit ?? 30, 50));
  const includeTasks = opts.includeTasks !== false;
  const includeSystem = opts.includeSystem === true;

  if (opts.channelId) {
    const targetRows = rowsOf<{
      id: string;
      type: string;
      parent_channel_id: string | null;
    }>(
      await db.execute(sql`
        SELECT c.id, c.type, c.parent_channel_id
        FROM channels c
        WHERE c.id = ${opts.channelId}::uuid
          AND c.server_id = ${opts.serverId}::uuid
          AND c.deleted_at IS NULL
        LIMIT 1
      `),
    );
    const target = targetRows[0];
    if (!target) return null;

    // Gate access: private/dm/joint (and their child threads/tasks) require channel_humans membership.
    const gateChannelId = (target.type === "thread" || target.type === "task") && target.parent_channel_id
      ? target.parent_channel_id
      : target.id;
    const gateRows = rowsOf<{ type: string; is_member: boolean }>(
      await db.execute(sql`
        SELECT
          c.type,
          EXISTS (
            SELECT 1 FROM channel_humans ch
            WHERE ch.channel_id = c.id AND ch.user_id = ${opts.userId}::uuid
          ) AS is_member
        FROM channels c
        WHERE c.id = ${gateChannelId}::uuid
          AND c.server_id = ${opts.serverId}::uuid
          AND c.deleted_at IS NULL
        LIMIT 1
      `),
    );
    const gate = gateRows[0];
    if (!gate) return null;
    if ((gate.type === "private" || gate.type === "dm" || gate.type === "joint") && !gate.is_member) {
      return null;
    }
  }

  const childTypes = includeTasks ? sql`('thread', 'task')` : sql`('thread')`;
  const beforeSeqClause = typeof opts.beforeSeq === "number" && Number.isFinite(opts.beforeSeq)
    ? sql`AND m.seq < ${opts.beforeSeq}`
    : sql``;
  const systemClause = includeSystem ? sql`` : sql`AND m.message_type IS DISTINCT FROM 'system'`;
  const cutoffIso = opts.historyCutoff instanceof Date && !Number.isNaN(opts.historyCutoff.getTime())
    ? opts.historyCutoff.toISOString()
    : null;
  const cutoffClause = cutoffIso ? sql`AND m.created_at >= ${cutoffIso}::timestamptz` : sql``;

  const scopeCte = opts.channelId
    ? sql`
        scope_channels AS (
          SELECT
            c.id,
            c.name,
            c.type,
            c.parent_channel_id,
            c.parent_message_id,
            c.task_id,
            COALESCE(p.name, c.name) AS root_channel_name,
            COALESCE(p.type, c.type) AS root_channel_type
          FROM channels c
          LEFT JOIN channels p ON p.id = c.parent_channel_id AND p.deleted_at IS NULL
          WHERE c.server_id = ${opts.serverId}::uuid
            AND c.deleted_at IS NULL
            AND (
              c.id = ${opts.channelId}::uuid
              OR (c.parent_channel_id = ${opts.channelId}::uuid AND c.type IN ${childTypes})
            )
        )
      `
    : sql`
        visible_roots AS (
          SELECT c.id, c.name, c.type
          FROM channels c
          WHERE c.server_id = ${opts.serverId}::uuid
            AND c.deleted_at IS NULL
            AND c.type IN ('channel', 'private', 'joint', 'dm')
            AND (
              c.type = 'channel'
              OR EXISTS (
                SELECT 1 FROM channel_humans ch
                WHERE ch.channel_id = c.id AND ch.user_id = ${opts.userId}::uuid
              )
            )
        ),
        scope_channels AS (
          SELECT
            r.id,
            r.name,
            r.type,
            NULL::uuid AS parent_channel_id,
            NULL::uuid AS parent_message_id,
            NULL::uuid AS task_id,
            r.name AS root_channel_name,
            r.type AS root_channel_type
          FROM visible_roots r
          UNION ALL
          SELECT
            c.id,
            c.name,
            c.type,
            c.parent_channel_id,
            c.parent_message_id,
            c.task_id,
            r.name AS root_channel_name,
            r.type AS root_channel_type
          FROM channels c
          JOIN visible_roots r ON r.id = c.parent_channel_id
          WHERE c.server_id = ${opts.serverId}::uuid
            AND c.deleted_at IS NULL
            AND c.type IN ${childTypes}
        )
      `;

  type FeedMessageRow = {
    message_id: string;
    seq: number | string;
    created_at: Date | string;
    channel_id: string;
    channel_name: string;
    channel_type: "channel" | "private" | "joint" | "dm" | "thread" | "task";
    parent_channel_id: string | null;
    parent_message_id: string | null;
    task_id: string | null;
    root_channel_name: string | null;
    root_channel_type: string | null;
    sender_type: "user" | "agent" | "external_projection";
    sender_id: string;
    content: string;
    user_name: string | null;
    user_display_name: string | null;
    user_avatar_url: string | null;
    agent_name: string | null;
    agent_display_name: string | null;
    agent_avatar_url: string | null;
    last_read_seq: number | string | null;
    parent_msg_content: string | null;
    task_number: number | null;
    task_title: string | null;
    task_source_msg_content: string | null;
    attachment_count: number | string;
  };

  const fetched = rowsOf<FeedMessageRow>(
    await db.execute(sql`
      WITH ${scopeCte}
      SELECT
        m.id AS message_id,
        m.seq,
        m.created_at,
        m.channel_id,
        sc.name AS channel_name,
        sc.type AS channel_type,
        sc.parent_channel_id,
        sc.parent_message_id,
        sc.task_id,
        sc.root_channel_name,
        sc.root_channel_type,
        m.sender_type,
        m.sender_id,
        m.content,
        u.name AS user_name,
        u.display_name AS user_display_name,
        u.avatar_url AS user_avatar_url,
        a.name AS agent_name,
        a.display_name AS agent_display_name,
        a.avatar_url AS agent_avatar_url,
        rc.last_read_seq,
        pm.content AS parent_msg_content,
        t.task_number,
        t.title AS task_title,
        tm.content AS task_source_msg_content,
        (
          SELECT count(*)::int
          FROM attachments att
          WHERE att.message_id = m.id AND att.revoked_at IS NULL
        ) AS attachment_count
      FROM messages m
      JOIN scope_channels sc ON sc.id = m.channel_id
      LEFT JOIN users u ON m.sender_type = 'user' AND m.sender_id = u.id::text
      LEFT JOIN agents a ON m.sender_type = 'agent' AND m.sender_id = a.id::text
      LEFT JOIN user_channel_read_cursors rc
        ON rc.user_id = ${opts.userId}::uuid AND rc.channel_id = m.channel_id
      LEFT JOIN messages pm ON pm.id = sc.parent_message_id
      LEFT JOIN tasks t ON t.id = sc.task_id
      LEFT JOIN messages tm ON tm.id = COALESCE(t.source_message_id, t.message_id)
      WHERE m.deleted_at IS NULL
        ${systemClause}
        ${beforeSeqClause}
        ${cutoffClause}
      ORDER BY m.seq DESC
      LIMIT ${limit + 1}
    `),
  );

  const hasMore = fetched.length > limit;
  const page = hasMore ? fetched.slice(0, limit) : fetched;

  const dmRootIds = new Set<string>();
  for (const row of page) {
    if (row.channel_type === "dm") dmRootIds.add(row.channel_id);
    if (row.root_channel_type === "dm" && row.parent_channel_id) dmRootIds.add(row.parent_channel_id);
  }
  const dmNames = await resolveDmDisplayNames(opts.userId, [...dmRootIds]);

  const items: ChannelActivityFeedItem[] = page.map((row) => {
    const seq = Number(row.seq);
    const lastReadSeq = row.last_read_seq == null ? 0 : Number(row.last_read_seq);
    const isSelf = row.sender_type === "user" && row.sender_id === opts.userId;
    const isUnread = !isSelf && seq > lastReadSeq;

    const rootChannelName = row.root_channel_name || row.channel_name || "";
    const dmKey = row.channel_type === "dm"
      ? row.channel_id
      : (row.root_channel_type === "dm" ? row.parent_channel_id : null);
    const channelDisplayName = (dmKey && dmNames.get(dmKey)) || rootChannelName;

    const parentPreviewRaw = row.channel_type === "task"
      ? (row.task_source_msg_content || row.task_title || null)
      : (row.parent_msg_content || null);

    const senderName = row.sender_type === "user"
      ? (row.user_name || "unknown")
      : row.sender_type === "agent"
        ? (row.agent_name || "unknown")
        : "external";
    const senderDisplayName = row.sender_type === "user"
      ? row.user_display_name
      : row.sender_type === "agent"
        ? row.agent_display_name
        : null;
    const senderAvatarUrl = row.sender_type === "user"
      ? row.user_avatar_url
      : row.sender_type === "agent"
        ? row.agent_avatar_url
        : null;

    return {
      messageId: row.message_id,
      seq,
      createdAt: toIsoString(row.created_at),
      channelId: row.channel_id,
      channelName: rootChannelName,
      channelDisplayName,
      channelType: row.channel_type ?? "channel",
      parentChannelId: row.parent_channel_id ?? null,
      parentMessageId: row.parent_message_id ?? null,
      parentMessagePreview: parentPreviewRaw ? makePreview(parentPreviewRaw, 120) : null,
      taskId: row.task_id ?? null,
      taskNumber: row.task_number ?? null,
      taskTitle: row.task_title ?? null,
      sender: {
        id: row.sender_id,
        name: senderName,
        displayName: senderDisplayName,
        type: row.sender_type,
        avatarUrl: senderAvatarUrl,
      },
      contentPreview: makePreview(row.content, 200),
      attachmentCount: Number(row.attachment_count ?? 0),
      isUnread,
    };
  });

  const nextBeforeSeq = hasMore && items.length > 0 ? items[items.length - 1]!.seq : null;
  return { items, hasMore, nextBeforeSeq };
}
