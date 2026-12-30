/* RAFT_PATCH_50_MESSAGE_PREVIEW_V1 */
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { agents, attachments, channels, users } from "../db/schema";
import { UUID_RE } from "../lib/messageId";

export type MessagePreviewChannelType =
  | "channel"
  | "private"
  | "joint"
  | "dm"
  | "thread"
  | "task";

export interface MessagePreviewSender {
  id: string;
  name: string;
  displayName: string | null;
  type: "user" | "agent";
}

export interface MessagePreviewPayload {
  messageId: string;
  channelId: string;
  channelName: string;
  channelType: MessagePreviewChannelType;
  sender: MessagePreviewSender;
  createdAt: string;
  contentPreview: string;
  hasAttachments: boolean;
}

export interface MessagePreviewSource {
  id: string;
  channelId: string;
  senderId: string;
  senderType: string;
  content: string | null;
  createdAt: Date | string;
}

export function buildContentPreview(raw: string | null | undefined, maxChars = 200): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  const collapsed = raw.replace(/[\r\n]+/g, " ").trim();
  if (collapsed.length === 0) return "";
  const chars = Array.from(collapsed);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("") : collapsed;
}

export async function buildMessagePreviewPayload(
  message: MessagePreviewSource,
  visibleChannelId: string,
): Promise<MessagePreviewPayload | null> {
  const db = getDb();

  const [[channelRow], [attachmentRow]] = await Promise.all([
    db
      .select({
        id: channels.id,
        name: channels.name,
        type: channels.type,
      })
      .from(channels)
      .where(eq(channels.id, visibleChannelId))
      .limit(1),
    db
      .select({ id: attachments.id })
      .from(attachments)
      .where(eq(attachments.messageId, message.id))
      .limit(1),
  ]);

  if (!channelRow) return null;

  const senderType: "user" | "agent" = message.senderType === "agent" ? "agent" : "user";
  let senderName = message.senderId;
  let senderDisplayName: string | null = null;

  if (UUID_RE.test(message.senderId)) {
    if (senderType === "agent") {
      const [agentRow] = await db
        .select({ name: agents.name, displayName: agents.displayName })
        .from(agents)
        .where(eq(agents.id, message.senderId))
        .limit(1);
      if (agentRow) {
        senderName = agentRow.name;
        senderDisplayName = agentRow.displayName ?? null;
      }
    } else {
      const [userRow] = await db
        .select({ name: users.name, displayName: users.displayName })
        .from(users)
        .where(eq(users.id, message.senderId))
        .limit(1);
      if (userRow) {
        senderName = userRow.name;
        senderDisplayName = userRow.displayName ?? null;
      }
    }
  }

  const createdAtIso =
    message.createdAt instanceof Date
      ? message.createdAt.toISOString()
      : new Date(message.createdAt).toISOString();

  return {
    messageId: message.id,
    channelId: channelRow.id,
    channelName: channelRow.name ?? "",
    channelType: channelRow.type as MessagePreviewChannelType,
    sender: {
      id: message.senderId,
      name: senderName,
      displayName: senderDisplayName,
      type: senderType,
    },
    createdAt: createdAtIso,
    contentPreview: buildContentPreview(message.content, 200),
    hasAttachments: Boolean(attachmentRow),
  };
}
