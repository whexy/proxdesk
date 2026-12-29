import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { cleanup, setup, settle } from "./helpers";
import { signUpWithSso } from "../../lib/onboarding";

afterEach(cleanup);

const password = "a-long-password-1";
const ZIJUN = "U0ZIJUN";
function start() {
  const app = setup();
  app.adapter.emails = { [ZIJUN]: "zijun@example.com", U0DEMOSAM: "sam@example.com" };
  const join = async (userRef: string, name = userRef, word = "link") => {
    await app.adapter.send(userRef, word, undefined, name);
    const { kind, text } = app.adapter.sent.at(-1)!;
    assert.equal(kind, "private");
    return text.match(/\/link\/([A-Za-z0-9_-]{43})/)![1];
  };
  const info = async (code: string) => (await app.call("", `/signup/${code}`)).json();
  const signUp = (code: string, data: object = { password }, origin?: string) =>
    app.call("", `/signup/${code}`, "POST", data, origin);
  /** Links the administrator's own Slack user. */
  const linkAdmin = () =>
    app.s.store.linkChatIdentity("slack", "U0ADMIN", "Boss", app.admin.id);
  return { ...app, join, info, signUp, linkAdmin };
}

test("someone from chat creates a web account with the email the platform confirmed", async () => {
  const { s, admin, join, info, signUp, call } = start();
  const code = await join(ZIJUN, "Zijun Hu");
  assert.deepEqual(await info(code), {
    state: "available",
    platformLabel: "Slack",
    userRef: ZIJUN,
    handle: "u0zijun",
    email: "zijun@example.com",
    admin: false,
    needsVM: true,
  });
  assert.equal((await signUp(code, { password }, "https://evil.example")).status, 403);
  assert.equal((await signUp(code, { password: "short" })).status, 400);
  // An email in the request is ignored: only the confirmed one counts.
  const created = await signUp(code, { password, email: "ceo@example.com", wanted: "alex-dev" });
  assert.equal(created.status, 201);
  const { user } = await created.json();
  assert.deepEqual(
    [user.email, user.name, user.role, user.enabled],
    ["zijun@example.com", "Zijun Hu", "member", true],
  );
  const token = created.headers.get("set-cookie")!.match(/management_session=([^;]+)/)![1];
  assert.deepEqual((await (await call(token, "/vms")).json()).vms, []);
  const { requests } = await (await call(token, "/vm-requests")).json();
  assert.deepEqual(requests.map((r: { wanted: string }) => r.wanted), ["alex-dev"]);
  assert.equal(s.store.chatIdentity("slack", ZIJUN)?.userId, user.id);
  assert.equal(s.store.authenticate("zijun@example.com", password)?.id, user.id);
  assert.equal((await signUp(code)).status, 404, "the link works once");
  assert.ok(s.store.audits(admin).some((e) => e.action === "Signed up" && /@u0zijun/.test(e.detail)));
});

test("signing up keeps a chat-only member's VMs, and a role given beforehand", async () => {
  const { s, admin, sam, join, info, signUp, session, call } = start();
  assert.equal(
    (await call(session(admin.id), `/users/${sam.id}`, "PATCH", { role: "admin" })).status,
    200,
  );
  const code = await join("U0DEMOSAM", "Sam Rivera");
  const page = await info(code);
  assert.deepEqual([page.state, page.admin, page.needsVM], ["available", true, false]);
  const { user } = await (await signUp(code)).json();
  assert.deepEqual([user.id, user.role, user.email], [sam.id, "admin", "sam@example.com"]);
  assert.equal(s.store.grants(sam.id)[0].vmId, 120);
});

test("sign-up is refused without a confirmed email, for existing accounts, and when disabled", async () => {
  const { s, adapter, sam, join, info, signUp } = start();
  const unknown = await join("U0NOEMAIL");
  assert.equal((await info(unknown)).state, "unavailable");
  assert.equal((await signUp(unknown)).status, 403);
  // The email has an account: they sign in to it instead of getting a second one.
  adapter.emails.U0MAYA = "maya@example.com";
  const taken = await join("U0MAYA");
  assert.equal((await info(taken)).state, "existing");
  assert.equal((await signUp(taken)).status, 409);
  assert.equal(s.store.chatIdentity("slack", "U0MAYA"), undefined);
  assert.equal((await info(await join("U0DEMOALEX"))).state, "existing");
  s.store.updateUser(sam.id, { enabled: false });
  const disabled = await join("U0DEMOSAM");
  assert.equal((await signUp(disabled)).status, 403);
  assert.equal(s.store.getUser(sam.id)?.email, null);
});

test("single sign-on completes sign-up only when both sides confirm the same email", async () => {
  const { s, join } = start();
  const code = await join(ZIJUN, "Zijun Hu");
  const identity = { issuer: "https://idp.example", subject: "s1" };
  assert.equal(signUpWithSso(s, code, { ...identity, email: "victim@example.com" }), undefined);
  assert.equal(s.store.chatIdentity("slack", ZIJUN), undefined);
  const user = signUpWithSso(s, code, { ...identity, email: "Zijun@example.com" })!;
  assert.equal(user.enabled, true);
  assert.equal(s.store.findOidc(identity.issuer, identity.subject)?.id, user.id);
  assert.equal(s.store.chatIdentity("slack", ZIJUN)?.userId, user.id);
});

test("a registered administrator links Slack, which merges their chat-only member", async () => {
  const { s, adapter, admin, sam, join, session, call } = start();
  await adapter.send(ZIJUN, "request gpu box", undefined, "Zijun Hu");
  await settle();
  assert.equal(adapter.prompts.length, 0, "no administrator is on chat yet");
  const code = await join("U0DEMOSAM", "Sam Rivera");
  const token = session(admin.id);
  assert.equal((await (await call(token, `/link/${code}`)).json()).linked, "chat-only");
  assert.equal((await call(token, `/link/${code}`, "POST", {})).status, 200);
  assert.equal(s.store.chatIdentity("slack", "U0DEMOSAM")?.userId, admin.id);
  assert.equal(s.store.getUser(sam.id), undefined);
  assert.equal(s.store.grants(admin.id)[0].vmId, 120);
  // Requests made before they joined chat reach them now.
  await settle();
  assert.deepEqual(adapter.prompts.map((p) => [p.userRef, p.prompt.requesterRef]), [["U0DEMOSAM", ZIJUN]]);
});

test("a request and its approval happen in chat, starting without an account", async () => {
  const { s, adapter, admin, linkAdmin } = start();
  linkAdmin();
  assert.match(await adapter.send(ZIJUN, "status"), /not linked.*request/);
  assert.match(await adapter.send(ZIJUN, "request alex-dev", undefined, "Zijun Hu"), /asked the administrators/);
  await settle();
  const user = s.store.getUser(s.store.chatIdentity("slack", ZIJUN)!.userId)!;
  assert.deepEqual([user.email, user.role, s.store.grants(user.id)], [null, "member", []]);
  const [{ userRef, prompt }] = adapter.prompts;
  assert.equal(userRef, "U0ADMIN");
  assert.equal(prompt.selected, 104);
  assert.deepEqual(prompt.permissions.filter((p) => !p.checked).map((p) => p.id), ["reset"]);
  const decision = {
    requestId: prompt.requestId,
    userRef: "U0ADMIN",
    decision: "approve" as const,
    vmId: 104,
    permissions: ["view", "reboot"],
  };
  // Only an administrator's own button press counts.
  for (const other of [ZIJUN, "U0DEMOALEX", "U0NOBODY"]) {
    await adapter.decide({ ...decision, userRef: other });
    assert.match(adapter.sent.at(-1)!.text, /Only a Proxdesk administrator/);
  }
  await adapter.decide({ ...decision, vmId: undefined });
  assert.match(adapter.sent.at(-1)!.text, /Choose a VM/);
  await adapter.decide({ ...decision, vmId: 9999 });
  assert.match(adapter.sent.at(-1)!.text, /not found/);
  assert.deepEqual(s.store.grants(user.id), []);
  await adapter.decide(decision);
  await settle();
  assert.deepEqual(s.store.grants(user.id)[0], { userId: user.id, vmId: 104, permissions: ["view", "reboot"] });
  assert.match(adapter.closed[0].text, /gave Zijun Hu access to alex-dev/);
  const told = adapter.sent.at(-1)!;
  assert.equal(told.target.user, ZIJUN);
  assert.match(told.text, /You now have access to alex-dev/);
  assert.match(await adapter.send(ZIJUN, "status"), /alex-dev \(VM 104\)/);
  await adapter.decide({ ...decision, decision: "decline" });
  assert.match(adapter.sent.at(-1)!.text, /already been handled/);
  assert.ok(s.store.audits(admin).some((e) => e.action === "Approved VM request" && /via Slack/.test(e.detail)));
});

test("new accounts from chat need a confirmed email, and requests are limited", async () => {
  const { s, adapter, linkAdmin } = start();
  linkAdmin();
  const before = s.store.users().length;
  assert.match(await adapter.send("U0NOEMAIL", "request alex-dev"), /not linked/);
  adapter.emails.U0MAYA = "maya@example.com";
  assert.match(await adapter.send("U0MAYA", "request alex-dev"), /already have a Proxdesk account/);
  assert.equal(s.store.users().length, before);
  assert.match(await adapter.send(ZIJUN, "request"), /Which VM do you need/);
  await adapter.send(ZIJUN, "request one");
  assert.match(await adapter.send(ZIJUN, "request ONE"), /already requested/);
  for (const n of ["two", "three", "four", "five"]) await adapter.send(ZIJUN, `request ${n}`);
  assert.match(await adapter.send(ZIJUN, "request six"), /5 requests waiting/);
  assert.match(await adapter.send("U0ADMIN", "request alex-dev"), /Administrators can already/);
});

test("requests can be decided on the web, and only by administrators", async () => {
  const { s, adapter, admin, alex, maya, session, call, linkAdmin } = start();
  linkAdmin();
  const alexToken = session(alex.id),
    adminToken = session(admin.id);
  const ask = async (wanted: string) =>
    (await (await call(alexToken, "/vm-requests", "POST", { wanted })).json()).request.id;
  const id = await ask("maya-research");
  const grant = { vmId: 104, permissions: ["reset"] };
  assert.equal((await call(alexToken, `/vm-requests/${id}/approve`, "POST", grant)).status, 403);
  assert.equal((await call(session(maya.id), `/vm-requests/${id}`, "DELETE")).status, 404);
  assert.deepEqual((await (await call(session(maya.id), "/vm-requests")).json()).requests, []);
  await settle();
  const before = s.store.grants(alex.id).find((g) => g.vmId === 104)!.permissions;
  const approved = await call(adminToken, `/vm-requests/${id}/approve`, "POST", grant);
  assert.deepEqual(await approved.json(), { requests: [] });
  // Approving adds to the access they already had.
  assert.deepEqual(s.store.grants(alex.id).find((g) => g.vmId === 104)!.permissions, [...before, "reset"]);
  await settle();
  assert.equal(adapter.closed.length, 1, "the prompt in chat closes");
  const declined = await ask("other");
  assert.equal((await call(adminToken, `/vm-requests/${declined}/decline`, "POST", {})).status, 200);
  const own = await (await call(alexToken, "/vm-requests")).json();
  assert.deepEqual(own.requests.map((r: { status: string }) => r.status), ["declined"]);
  const withdrawn = await ask("third");
  assert.equal((await call(alexToken, `/vm-requests/${withdrawn}`, "DELETE")).status, 200);
  assert.equal(s.store.vmRequest(withdrawn), undefined);
});

test("a promoted member hears about it and gets the waiting requests", async () => {
  const { adapter, admin, alex, session, call } = start();
  await adapter.send(ZIJUN, "request alex-dev", undefined, "Zijun Hu");
  await call(session(admin.id), `/users/${alex.id}`, "PATCH", { role: "admin" });
  await settle();
  assert.ok(adapter.sent.some((m) => m.target.user === "U0DEMOALEX" && /now a Proxdesk administrator/.test(m.text)));
  assert.deepEqual(adapter.prompts.map((p) => p.userRef), ["U0DEMOALEX"]);
});
