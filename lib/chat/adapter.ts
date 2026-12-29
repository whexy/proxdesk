import type { Permission } from "../types";
import type { ChatMessage } from "./message";

/**
 * Where a reply goes. Adapters may add their own string fields; the whole
 * target must stay JSON-serializable, because completion notifications are
 * stored with the operation and sent after the request has been answered,
 * possibly by a restarted server.
 */
export type ChatTarget = {
  conversation: string;
  /** The thread to answer in, when the platform has threads. */
  thread?: string;
  /** The requester's platform user ID. */
  user: string;
  [key: string]: string | undefined;
};

export type IncomingMessage = {
  /** The adapter id, such as "slack". */
  platform: string;
  userRef: string;
  /** The display name, which anyone can set to imitate someone else. */
  userName: string;
  /**
   * The sender's unique platform username, such as a Slack or Discord
   * username; no one else can hold it at the same time. Empty when the
   * platform has none or the adapter cannot look it up.
   */
  userHandle: string;
  /**
   * An email the platform has confirmed belongs to the sender, and only for
   * members of the workspace the bot serves. The sender can create a Proxdesk
   * account with it, so leave it out when either is uncertain.
   */
  verifiedEmail?: string;
  conversation: string;
  thread?: string;
  /** The text with the bot mention removed. */
  text: string;
  target: ChatTarget;
  /** How users address the bot, such as "Proxdesk", for help texts; empty when unknown. */
  botName: string;
};

/** A person in the adapter's directory, such as a member of the bot's channels. */
export type ChatMember = { ref: string; name: string; handle: string };

export type AdapterStatus = {
  state: "connecting" | "connected" | "disconnected";
  lastError: string;
};

/** Asks an administrator to approve or decline a member's VM request. */
export type ApprovalPrompt = {
  requestId: string;
  message: ChatMessage;
  /** The requester's user ID on this platform, which `requester` in the message mentions. */
  requesterRef?: string;
  vms: { id: number; name: string }[];
  selected?: number;
  permissions: { id: Permission; label: string; checked: boolean }[];
};
/** Where a prompt was sent; stored with the request, so it must stay JSON-serializable. */
export type ApprovalRef = {
  platform: string;
  /** The administrator it was sent to. */
  userRef: string;
  conversation: string;
  message: string;
};
export type ApprovalDecision = {
  requestId: string;
  /** Who pressed the button, as authenticated by the platform. */
  userRef: string;
  decision: "approve" | "decline";
  vmId?: number;
  permissions: string[];
};

export interface ChatAdapter {
  /** Stable identifier stored with chat identities; never change it once released. */
  readonly id: string;
  /** Human-readable platform name, such as "Slack". */
  readonly label: string;
  start(): void;
  stop(): void;
  status(): AdapterStatus;
  /** Called once, before start(); the adapter passes every message addressed to the bot. */
  onMessage(handler: (message: IncomingMessage) => Promise<void>): void;
  /** Answers the requester where they asked. */
  reply(target: ChatTarget, message: ChatMessage): Promise<void>;
  /** Sends a later follow-up, such as a completion, to a stored target. */
  notify(target: ChatTarget, message: ChatMessage): Promise<void>;
  /** A reply only the requester can see; without it the bot replies in the thread. */
  privateReply?(target: ChatTarget, message: ChatMessage): Promise<void>;
  /** A message to one person outside any conversation, such as a decision on their request. */
  directMessage?(userRef: string, message: ChatMessage): Promise<void>;
  /** Sends an approval prompt with controls; without it, administrators get a message pointing to the web. */
  requestApproval?(
    userRef: string,
    prompt: ApprovalPrompt,
  ): Promise<Pick<ApprovalRef, "conversation" | "message">>;
  /** Replaces a sent prompt, controls included, with its outcome. */
  closeApproval?(ref: ApprovalRef, message: ChatMessage): Promise<void>;
  /** Called once, before start(), when the adapter has requestApproval. */
  onDecision?(handler: (decision: ApprovalDecision) => Promise<void>): void;
  /** People an administrator can link to accounts. */
  directory?(): Promise<ChatMember[]>;
}
