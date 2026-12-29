import WebSocket from "ws";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  AdapterStatus,
  ChatAdapter,
  ChatMember,
  ApprovalDecision,
  ApprovalPrompt,
  ApprovalRef,
  ChatTarget,
  IncomingMessage,
} from "./adapter";
import { render, slackMarkup, type ChatMessage } from "./message";

export type SlackSettings = {
  appToken: string;
  botToken: string;
  /** Channel IDs whose members form the directory. */
  channels: string[];
};
export type SlackCall = (
  token: string,
  method: string,
  params: Record<string, string>,
) => Promise<Record<string, any>>;
export type SlackMention = {
  user?: string;
  bot_id?: string;
  text?: string;
  channel?: string;
  ts?: string;
  thread_ts?: string;
};

export const slackCall: SlackCall = async (token, method, params) => {
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await response.json()) as Record<string, any>;
  if (!data.ok) throw new Error(`Slack ${method} failed: ${data.error}`);
  const scopes = response.headers.get("x-oauth-scopes");
  return scopes === null ? data : { ...data, scopes };
};

type Sender = {
  name: string;
  handle: string;
  /** Present only when Slack has confirmed it. */
  email?: string;
  teams: string[];
  expires: number;
};

const leadingMention = /^\s*<@[A-Z0-9]+(\|[^>]*)?>/;
/** Slack escapes these three characters in the text of events. */
const unescape = (value: string) =>
  value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const plainText = (value: string) => ({
  type: "plain_text",
  // Slack refuses option labels over 75 characters.
  text: value.length > 75 ? `${value.slice(0, 74)}…` : value,
});
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Slack through Socket Mode: an outbound WebSocket, so the server needs no public URL. */
export class SlackAdapter implements ChatAdapter {
  readonly id = "slack";
  readonly label = "Slack";
  private state: AdapterStatus["state"] = "disconnected";
  private lastError = "";
  private running = false;
  private socket?: WebSocket;
  private handler?: (message: IncomingMessage) => Promise<void>;
  private decide?: (decision: ApprovalDecision) => Promise<void>;
  private seen = new Map<string, number>();
  private members?: { list?: ChatMember[]; error?: Error; expires: number };
  private names = new Map<string, Sender>();
  private bot?: { id: string; name: string; team: string };
  constructor(
    private settings: SlackSettings,
    private call: SlackCall = slackCall,
  ) {}
  status(): AdapterStatus {
    return { state: this.state, lastError: this.lastError };
  }
  onMessage(handler: (message: IncomingMessage) => Promise<void>) {
    this.handler = handler;
  }
  start() {
    if (this.running) return;
    this.running = true;
    void this.connectLoop();
  }
  stop() {
    this.running = false;
    this.socket?.close();
  }
  private async connectLoop() {
    let delay = 1000;
    while (this.running) {
      this.state = "connecting";
      try {
        if (await this.connect()) delay = 1000;
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        console.error("Slack connection failed:", this.lastError);
      }
      this.state = "disconnected";
      if (!this.running) break;
      await sleep(delay);
      delay = Math.min(delay * 2, 60_000);
    }
  }
  /** Resolves when the socket closes; true if Slack accepted the connection. */
  private async connect() {
    const { url } = await this.call(
      this.settings.appToken,
      "apps.connections.open",
      {},
    );
    const ws = new WebSocket(url);
    this.socket = ws;
    let greeted = false,
      alive = true;
    // A half-open TCP connection would otherwise leave the bot silently deaf.
    const heartbeat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 30_000);
    ws.on("pong", () => (alive = true));
    ws.on("message", (data) => {
      alive = true;
      let message: Record<string, any>;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (message.envelope_id)
        ws.send(JSON.stringify({ envelope_id: message.envelope_id }));
      if (message.type === "hello") {
        greeted = true;
        this.state = "connected";
        this.lastError = "";
      } else if (message.type === "disconnect") ws.close();
      else if (
        message.type === "events_api" &&
        this.firstDelivery(message.payload?.event_id)
      ) {
        const event = message.payload?.event;
        if (event?.type === "app_mention") void this.handleMention(event);
      } else if (message.type === "interactive")
        void this.handleInteraction(message.payload);
    });
    await new Promise<void>((resolve) => {
      ws.on("close", () => resolve());
      ws.on("error", (error) => {
        this.lastError = error.message;
        resolve();
      });
    });
    clearInterval(heartbeat);
    ws.terminate();
    return greeted;
  }
  /** Slack redelivers unacknowledged events; replaying one must not repeat a power action. */
  private firstDelivery(eventId: string | undefined) {
    const now = Date.now();
    for (const [id, expires] of this.seen)
      if (expires < now) this.seen.delete(id);
    if (!eventId) return true;
    if (this.seen.has(eventId)) return false;
    this.seen.set(eventId, now + 10 * 60_000);
    return true;
  }
  async handleMention(event: SlackMention) {
    if (!event.user || event.bot_id || !event.channel || !event.ts) return;
    const thread = event.thread_ts || event.ts;
    try {
      const [sender, bot] = await Promise.all([
        this.sender(event.user),
        this.identity(),
      ]);
      // Only the bot's own mention is removed; any other mention stays in the
      // text, so the command parser rejects it instead of ignoring it.
      const text = bot.id
        ? (event.text || "").replace(
            new RegExp(`<@${escapeRegExp(bot.id)}(\\|[^>]*)?>`, "g"),
            " ",
          )
        : (event.text || "").replace(leadingMention, " ");
      await this.handler?.({
        platform: this.id,
        userRef: event.user,
        userName: sender.name,
        userHandle: sender.handle,
        // Slack Connect brings in people from other organizations, whose
        // administrators can give them any address.
        verifiedEmail:
          bot.team && sender.teams.includes(bot.team) ? sender.email : undefined,
        conversation: event.channel,
        thread,
        text: unescape(text).trim(),
        target: { conversation: event.channel, thread, user: event.user },
        botName: bot.name,
      });
    } catch (error) {
      console.error("Slack request failed:", error);
    }
  }
  onDecision(handler: (decision: ApprovalDecision) => Promise<void>) {
    this.decide = handler;
  }
  /** Buttons act; changing the VM or permissions only updates the state sent with them. */
  async handleInteraction(payload: Record<string, any> | undefined) {
    const action = payload?.actions?.[0];
    const decision = action?.action_id;
    if (
      payload?.type !== "block_actions" ||
      !payload.user?.id ||
      (decision !== "approve" && decision !== "decline")
    )
      return;
    const state = payload.state?.values;
    try {
      await this.decide?.({
        requestId: String(action.value),
        userRef: payload.user.id,
        decision,
        vmId: Number(state?.vm?.vm?.selected_option?.value) || undefined,
        permissions: (state?.permissions?.permissions?.selected_options ?? []).map(
          (option: { value: string }) => option.value,
        ),
      });
    } catch (error) {
      console.error("Slack decision failed:", error);
    }
  }
  async requestApproval(userRef: string, prompt: ApprovalPrompt) {
    const text = render(prompt.message, slackMarkup, prompt.requesterRef ?? userRef);
    const vmOption = (vm: { id: number; name: string }) => ({
      text: plainText(`${vm.name} (VM ${vm.id})`),
      value: String(vm.id),
    });
    const permissions = prompt.permissions.map((p) => ({
      option: { text: plainText(p.label), value: p.id },
      checked: p.checked,
    }));
    const selected = prompt.vms.find((vm) => vm.id === prompt.selected);
    // Slack accepts at most 100 options and refuses an empty list.
    const vms = prompt.vms.slice(0, 100);
    if (selected && !vms.includes(selected)) vms[vms.length - 1] = selected;
    const blocks = [
      { type: "section", text: { type: "mrkdwn", text } },
      ...(vms.length
        ? [
            {
              type: "section",
              block_id: "vm",
              text: { type: "mrkdwn", text: "*VM*" },
              accessory: {
                type: "static_select",
                action_id: "vm",
                placeholder: plainText("Choose a VM"),
                options: vms.map(vmOption),
                ...(selected ? { initial_option: vmOption(selected) } : {}),
              },
            },
          ]
        : []),
      {
        type: "actions",
        block_id: "permissions",
        elements: [
          {
            type: "checkboxes",
            action_id: "permissions",
            options: permissions.map((p) => p.option),
            initial_options: permissions.filter((p) => p.checked).map((p) => p.option),
          },
        ],
      },
      {
        type: "actions",
        block_id: "decision",
        elements: [
          {
            type: "button",
            action_id: "approve",
            style: "primary",
            text: plainText("Approve"),
            value: prompt.requestId,
          },
          {
            type: "button",
            action_id: "decline",
            text: plainText("Decline"),
            value: prompt.requestId,
          },
        ],
      },
    ];
    const sent = await this.call(this.settings.botToken, "chat.postMessage", {
      channel: userRef,
      text,
      blocks: JSON.stringify(blocks),
    });
    // Updating needs the direct-message channel, not the user it was addressed to.
    return { conversation: String(sent.channel), message: String(sent.ts) };
  }
  async closeApproval(ref: ApprovalRef, message: ChatMessage) {
    await this.call(this.settings.botToken, "chat.update", {
      channel: ref.conversation,
      ts: ref.message,
      text: render(message, slackMarkup, ref.userRef),
      blocks: "[]",
    });
  }
  private text(target: ChatTarget, message: ChatMessage) {
    return render(message, slackMarkup, target.user);
  }
  async reply(target: ChatTarget, message: ChatMessage) {
    await this.call(this.settings.botToken, "chat.postMessage", {
      channel: target.conversation,
      ...(target.thread ? { thread_ts: target.thread } : {}),
      text: this.text(target, message),
    });
  }
  notify(target: ChatTarget, message: ChatMessage) {
    return this.reply(target, message);
  }
  async privateReply(target: ChatTarget, message: ChatMessage) {
    await this.call(this.settings.botToken, "chat.postEphemeral", {
      channel: target.conversation,
      user: target.user,
      ...(target.thread ? { thread_ts: target.thread } : {}),
      text: this.text(target, message),
    });
  }
  async directMessage(userRef: string, message: ChatMessage) {
    await this.reply({ conversation: userRef, user: userRef }, message);
  }
  /**
   * The bot's user ID, handle, and workspace. All are empty while Slack can't say, so
   * the help still goes out; the request is retried on the next mention.
   */
  private async identity() {
    if (!this.bot)
      try {
        const { user, user_id, team_id } = await this.call(this.settings.botToken, "auth.test", {});
        this.bot = { id: user_id || "", name: user || "", team: team_id || "" };
      } catch (error) {
        console.error("Slack auth.test failed:", error);
      }
    return this.bot ?? { id: "", name: "", team: "" };
  }
  private async profile(id: string) {
    const { user } = await this.call(this.settings.botToken, "users.info", { user: id });
    return user as Record<string, any>;
  }
  /** Names stored when the sender links their account; the ID stands in when Slack can't say. */
  private async sender(id: string): Promise<Sender> {
    const cached = this.names.get(id);
    if (cached && cached.expires > Date.now()) return cached;
    try {
      const user = await this.profile(id);
      const entry: Sender = {
        name: (user.profile?.real_name || user.real_name || user.name || id) as string,
        handle: (user.name || "") as string,
        email:
          user.is_email_confirmed === true && !user.is_stranger
            ? (user.profile?.email as string | undefined)
            : undefined,
        // On Enterprise Grid, one person belongs to several workspaces.
        teams: [user.team_id, ...(user.enterprise_user?.teams ?? [])].filter(
          Boolean,
        ) as string[],
        expires: Date.now() + 10 * 60_000,
      };
      this.names.set(id, entry);
      return entry;
    } catch (error) {
      console.error("Slack users.info failed:", error);
      return { name: id, handle: "", teams: [], expires: 0 };
    }
  }
  /**
   * Members of the configured channels. Successful lists are kept for five
   * minutes and failures for 30 seconds, so the members page cannot make the
   * bot exceed Slack's rate limits.
   */
  async directory(): Promise<ChatMember[]> {
    const cached = this.members;
    if (cached && cached.expires > Date.now()) {
      if (cached.error) throw cached.error;
      return cached.list!;
    }
    try {
      const list = await this.listMembers();
      this.members = { list, expires: Date.now() + 5 * 60_000 };
      return list;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.members = { error: failure, expires: Date.now() + 30_000 };
      throw failure;
    }
  }
  private async pages(method: string, params: Record<string, string>, key: string) {
    const items: any[] = [];
    let cursor = "";
    do {
      const page = await this.call(this.settings.botToken, method, {
        ...params,
        limit: "200",
        ...(cursor ? { cursor } : {}),
      });
      items.push(...(page[key] ?? []));
      cursor = page.response_metadata?.next_cursor || "";
    } while (cursor);
    return items;
  }
  private async listMembers() {
    const ids = new Set<string>();
    for (const channel of this.settings.channels)
      for (const id of await this.pages("conversations.members", { channel }, "members"))
        ids.add(id);
    const list: ChatMember[] = [];
    for (const user of await this.pages("users.list", {}, "members")) {
      if (!ids.has(user.id) || user.is_bot || user.deleted || user.id === "USLACKBOT") continue;
      list.push({
        ref: user.id,
        name: user.profile?.real_name || user.real_name || user.name,
        handle: user.profile?.display_name || user.name,
      });
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }
}
