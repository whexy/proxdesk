import { AppError, type Services } from "./services";
import { accountLabel } from "./store";
import type {
  ApprovalDecision,
  ApprovalPrompt,
  ChatAdapter,
  IncomingMessage,
} from "./chat/adapter";
import {
  bold,
  code as codeText,
  icon,
  link,
  requester,
  text,
  type ChatMessage,
  type Inline,
} from "./chat/message";
import {
  permissions as allPermissions,
  type Permission,
  type User,
  type VM,
  type VMRequest,
} from "./types";

/** The chat user a link code was issued to. */
export type ChatApplicant = {
  platform: string;
  userRef: string;
  /** Confirmed by the chat platform; absent when it cannot vouch for one. */
  verifiedEmail?: string;
};
export type SignUpState =
  /** member is the chat-only member the new account takes over, with its VMs. */
  | { state: "available"; email: string; member?: User }
  | { state: "existing" }
  | { state: "unavailable"; reason: string };

/**
 * Whether this chat user may create their own account. The account's email is
 * always the one the platform confirmed: single sign-on links accounts by
 * email, so a self-chosen address could capture someone else's sign-in.
 */
export function signUpState(s: Services, who: ChatApplicant): SignUpState {
  const identity = s.store.chatIdentity(who.platform, who.userRef);
  const linked = identity && s.store.getUser(identity.userId);
  if (linked && linked.email !== null) return { state: "existing" };
  if (!who.verifiedEmail)
    return {
      state: "unavailable",
      reason:
        "Your email address could not be confirmed through chat, so you cannot create an account here. Ask an administrator for one.",
    };
  if (s.store.findEmail(who.verifiedEmail)) return { state: "existing" };
  if (linked && !linked.enabled)
    return {
      state: "unavailable",
      reason: "Your account is disabled. Ask an administrator to enable it.",
    };
  return { state: "available", email: who.verifiedEmail, member: linked };
}

type Credential =
  | { password: string }
  | { oidc: { issuer: string; subject: string } };

/** Redeems the link code for an enabled member account linked to its chat user. */
export function signUp(s: Services, code: string, credential: Credential): User {
  return s.store.transaction(() => {
    const pending = s.store.linkCode(code);
    if (!pending) throw new AppError(404, "This link is invalid or has expired");
    const result = signUpState(s, pending);
    if (result.state === "existing")
      throw new AppError(409, "You already have an account. Sign in instead.");
    if (result.state === "unavailable") throw new AppError(403, result.reason);
    const { email, member } = result;
    let user: User;
    if (member) {
      user = s.store.updateUser(member.id, {
        email,
        ...("password" in credential ? { password: credential.password } : {}),
      });
      if ("oidc" in credential)
        s.store.linkOidc(member.id, credential.oidc.issuer, credential.oidc.subject);
    } else {
      user = s.store.createUser({
        email,
        name: pending.displayName.trim().slice(0, 100) || email,
        role: "member",
        enabled: true,
        ...credential,
      });
      s.store.linkChatIdentity(
        pending.platform,
        pending.userRef,
        pending.displayName,
        user.id,
      );
    }
    s.store.deleteLinkCode(code);
    s.store.audit(
      user,
      "Signed up",
      accountLabel(user),
      `${s.chat?.adapter(pending.platform)?.label ?? pending.platform} · ${pending.handle ? `@${pending.handle}` : pending.userRef}${member ? " · was chat only" : ""}`,
    );
    return user;
  });
}

/**
 * Completes sign-up for someone who chose single sign-on on the link page.
 * Only when the provider and the chat platform vouch for the same email is it
 * certain that the person signing in is the one the link was issued to.
 */
export function signUpWithSso(
  s: Services,
  code: string,
  identity: { issuer: string; subject: string; email: string },
): User | undefined {
  const pending = s.store.linkCode(code);
  if (pending?.verifiedEmail?.toLowerCase() !== identity.email.toLowerCase())
    return undefined;
  if (signUpState(s, pending).state !== "available") return undefined;
  if (s.store.findOidc(identity.issuer, identity.subject)) return undefined;
  return signUp(s, code, {
    oidc: { issuer: identity.issuer, subject: identity.subject },
  });
}

/**
 * The account a chat request is filed under. Someone new gets a chat-only
 * member, which has no access until a request is approved and becomes a web
 * account if they sign up. Undefined when they must link or ask instead.
 */
export function requesterAccount(s: Services, who: IncomingMessage): User | undefined {
  const identity = s.store.chatIdentity(who.platform, who.userRef);
  if (identity) return undefined;
  const result = signUpState(s, who);
  if (result.state === "existing")
    throw new AppError(
      409,
      "You already have a Proxdesk account. Mention me with “join” to link it, then ask again.",
    );
  if (result.state === "unavailable") return undefined;
  return s.store.transaction(() => {
    const user = s.store.createUser({
      email: null,
      name: who.userName.trim().slice(0, 100) || who.userRef,
      role: "member",
      enabled: true,
    });
    s.store.linkChatIdentity(who.platform, who.userRef, who.userName, user.id);
    s.store.audit(
      user,
      "Created chat-only account",
      user.name,
      `${s.chat?.adapter(who.platform)?.label ?? who.platform} · ${who.userRef} · ${result.email}`,
    );
    return user;
  });
}

const maxPending = 5;
export function requestVM(s: Services, who: User, wanted: string): VMRequest {
  if (who.role === "admin")
    throw new AppError(409, "Administrators can already use every managed VM");
  const request = s.store.transaction(() => {
    const pending = s.store.vmRequests(who.id).filter((r) => r.status === "pending");
    if (pending.some((r) => r.wanted.toLowerCase() === wanted.toLowerCase()))
      throw new AppError(409, "You have already requested this VM");
    if (pending.length >= maxPending)
      throw new AppError(
        409,
        `You have ${maxPending} requests waiting. Wait for an administrator to decide.`,
      );
    const created = s.store.createVMRequest(who.id, wanted);
    s.store.audit(who, "Requested VM access", wanted);
    return created;
  });
  void promptAdmins(s, [request]);
  return request;
}

const permissionLabels: Record<Permission, string> = {
  view: "View status",
  start: "Start",
  reboot: "Reboot",
  shutdown: "Shut down",
  reset: "Force reset",
  console: "Console",
};
/** The VM a request names exactly, by name or ID. */
export const requestedVM = <T extends Pick<VM, "id" | "name">>(wanted: string, vms: T[]) =>
  vms.find(
    (vm) =>
      vm.name.toLowerCase() === wanted.toLowerCase() || String(vm.id) === wanted,
  );

/**
 * Who asks, for an administrator. Anyone can set their display name to
 * someone else's, so it never stands alone: the platform's own mention, the
 * email, or the user ID goes with it.
 */
function describeRequest(s: Services, request: VMRequest, platform: string) {
  const identities = s.store.chatIdentities(request.userId);
  const here = identities.find((i) => i.platform === platform);
  const proof =
    request.userEmail ?? identities.map((i) => `${i.platform} ${i.userRef}`).join(", ");
  const who: Inline[] = [here ? requester : bold(request.userName), ` (${proof})`];
  return { who, requesterRef: here?.userRef };
}

/** Asks administrators on chat to decide; each is asked once per request. */
export async function promptAdmins(
  s: Services,
  requests = s.store.pendingVMRequests(),
  adminId?: string,
) {
  const admins = s.store
    .users()
    .filter((u) => u.role === "admin" && u.enabled && (!adminId || u.id === adminId));
  const recipients = admins.flatMap((u) => s.store.chatIdentities(u.id));
  if (!requests.length || !recipients.length) return;
  let vms: VM[] = [];
  try {
    vms = await s.managedInventory();
  } catch (error) {
    console.error("Could not list VMs for a request:", error);
  }
  for (const request of requests)
    for (const { platform, userRef } of recipients) {
      const adapter = s.chat?.adapter(platform);
      const asked = s.store
        .vmRequestPrompts(request.id)
        .some((p) => p.platform === platform && p.userRef === userRef);
      if (!adapter || asked) continue;
      const { who, requesterRef } = describeRequest(s, request, platform);
      try {
        if (adapter.requestApproval && vms.length) {
          const prompt: ApprovalPrompt = {
            requestId: request.id,
            message: text(...who, " requests a VM: ", bold(request.wanted)),
            requesterRef,
            vms: vms.map(({ id, name }) => ({ id, name })),
            selected: requestedVM(request.wanted, vms)?.id,
            permissions: allPermissions.map((id) => ({
              id,
              label: permissionLabels[id],
              checked: id !== "reset",
            })),
          };
          const sent = await adapter.requestApproval(userRef, prompt);
          const ref = { platform, userRef, ...sent };
          s.store.addVMRequestPrompt(request.id, ref);
        } else
          await adapter.directMessage?.(
            userRef,
            text(
              bold(request.userName),
              ` (${request.userEmail ?? requesterRef ?? "chat only"}) requests a VM: `,
              bold(request.wanted),
              ". Decide under Members in ",
              link(s.config.origin, "Proxdesk"),
              ".",
            ),
          );
      } catch (error) {
        console.error(`${adapter.label} approval prompt failed:`, error);
      }
    }
}

/** Replaces every administrator's prompt, so no one decides a request twice. */
async function closePrompts(
  s: Services,
  refs: ReturnType<Services["store"]["vmRequestPrompts"]>,
  message: ChatMessage,
) {
  for (const ref of refs) {
    const adapter = s.chat?.adapter(ref.platform);
    try {
      await adapter?.closeApproval?.(ref, message);
    } catch (error) {
      console.error(`${adapter?.label} prompt update failed:`, error);
    }
  }
}

function pendingRequest(s: Services, id: string) {
  const request = s.store.vmRequest(id);
  if (!request) throw new AppError(404, "Request not found");
  if (request.status !== "pending")
    throw new AppError(409, "This request has already been handled");
  return request;
}
const requesterName = (r: VMRequest) =>
  r.userEmail ? `${r.userName} (${r.userEmail})` : r.userName;

export function withdrawRequest(s: Services, who: User, id: string) {
  const { request, refs } = s.store.transaction(() => {
    if (s.store.vmRequest(id)?.userId !== who.id)
      throw new AppError(404, "Request not found");
    const request = pendingRequest(s, id);
    const refs = s.store.vmRequestPrompts(id);
    s.store.deleteVMRequest(id);
    s.store.audit(who, "Withdrew VM request", request.wanted);
    return { request, refs };
  });
  void closePrompts(
    s,
    refs,
    text(`${requesterName(request)} withdrew the request for `, bold(request.wanted), "."),
  );
}

export function approveRequest(
  s: Services,
  admin: User,
  id: string,
  vm: { id: number; name: string },
  permissions: Permission[],
  via?: string,
) {
  const request = s.store.transaction(() => {
    const request = pendingRequest(s, id);
    // Approval only ever adds access: the person may already have this VM.
    const current =
      s.store.grants(request.userId).find((g) => g.vmId === vm.id)?.permissions ?? [];
    const granted = [...new Set<Permission>(["view", ...current, ...permissions])];
    s.store.grant(request.userId, vm.id, granted);
    s.store.decideVMRequest(id, "approved");
    s.store.audit(
      admin,
      "Approved VM request",
      vm.name,
      `${request.userEmail ?? request.userName} · ${granted.join(", ")}${via ? ` · via ${via}` : ""}`,
    );
    return request;
  });
  void closePrompts(
    s,
    s.store.vmRequestPrompts(id),
    text(icon("ok"), ` ${admin.name} gave ${requesterName(request)} access to `, bold(vm.name), "."),
  );
  void s.chat?.tell(
    request.userId,
    text(
      icon("ok"),
      " You now have access to ",
      bold(vm.name),
      ". Mention me in the channel to use it",
      ...(request.userEmail
        ? [", or open ", link(s.config.origin, "Proxdesk"), "."]
        : ["."]),
    ),
  );
}

export function declineRequest(s: Services, admin: User, id: string, via?: string) {
  const request = s.store.transaction(() => {
    const request = pendingRequest(s, id);
    s.store.decideVMRequest(id, "declined");
    s.store.audit(
      admin,
      "Declined VM request",
      request.wanted,
      `${request.userEmail ?? request.userName}${via ? ` · via ${via}` : ""}`,
    );
    return request;
  });
  void closePrompts(
    s,
    s.store.vmRequestPrompts(id),
    text(`${admin.name} declined the request from ${requesterName(request)} for `, bold(request.wanted), "."),
  );
  void s.chat?.tell(
    request.userId,
    text(icon("error"), ` ${admin.name} declined your request for `, bold(request.wanted), "."),
  );
}

/** A button press on a prompt, checked against the presser's account as it is now. */
export async function decideInChat(
  s: Services,
  adapter: ChatAdapter,
  input: ApprovalDecision,
) {
  const currentAdmin = () => {
    const identity = s.store.chatIdentity(adapter.id, input.userRef);
    const user = identity && s.store.getUser(identity.userId);
    if (!user?.enabled || user.role !== "admin")
      throw new AppError(403, "Only a Proxdesk administrator can decide this request.");
    return user;
  };
  try {
    const admin = currentAdmin();
    if (input.decision === "decline")
      return declineRequest(s, admin, input.requestId, adapter.label);
    if (!input.vmId) throw new AppError(400, "Choose a VM, then approve.");
    const permissions = allPermissions.filter((p) => input.permissions.includes(p));
    if (!permissions.length)
      throw new AppError(400, "Choose at least one permission, then approve.");
    const vm = await s.vm(admin, input.vmId, "view");
    approveRequest(s, currentAdmin(), input.requestId, vm, permissions, adapter.label);
  } catch (error) {
    const expected = error instanceof AppError && error.status < 500;
    if (!expected) console.error(`${adapter.label} decision failed:`, error);
    await adapter.directMessage?.(
      input.userRef,
      text(
        icon("error"),
        ` ${expected ? error.message : "I couldn't reach the hypervisor. Try again, or check the server."}`,
      ),
    );
  }
}

/** Links the code's chat user to the signed-in account; the caller supplies the consent. */
export function linkAccount(s: Services, code: string, who: User, move: boolean) {
  const result = s.store.transaction(() => {
    const pending = s.store.linkCode(code);
    if (!pending) throw new AppError(404, "This link is invalid or has expired");
    const { platform, userRef, displayName } = pending;
    const current = s.store.chatIdentity(platform, userRef);
    const previous =
      current && current.userId !== who.id
        ? s.store.getUser(current.userId)
        : undefined;
    const merged = previous && s.store.chatOnlyMember(platform, userRef);
    if (previous && !merged && !move)
      throw new AppError(
        409,
        "This chat account is linked to another Proxdesk account. Confirm moving it to yours.",
      );
    if (merged) s.store.mergeChatOnlyMember(merged, who);
    s.store.deleteLinkCode(code);
    const identity = s.store.linkChatIdentity(platform, userRef, displayName, who.id);
    const source = merged
      ? ` · merged chat-only member ${merged.name}`
      : previous
        ? ` · moved from ${accountLabel(previous)}`
        : "";
    s.store.audit(
      who,
      "Linked chat identity",
      displayName,
      `${s.chat?.adapter(platform)?.label ?? platform} · ${accountLabel(who)}${source}`,
    );
    return identity;
  });
  if (s.store.getUser(who.id)?.role === "admin") void promptAdmins(s, undefined, who.id);
  return result;
}

/** Welcomes a new administrator on chat and hands over the waiting requests. */
export async function onPromoted(s: Services, user: User) {
  await s.chat?.tell(
    user.id,
    text(
      "You are now a Proxdesk administrator. I'll send you VM requests here. Manage members in ",
      link(s.config.origin, "Proxdesk"),
      ".",
      ...(user.email === null
        ? [" To sign in there, mention me in the channel with ", codeText("join"), "."]
        : []),
    ),
  );
  await promptAdmins(s, undefined, user.id);
}
