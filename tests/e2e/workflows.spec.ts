import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { WebSocketServer } from "ws";
import { once } from "node:events";

async function signIn(page: Page, role: "administrator" | "member") {
  await page.goto("/");
  await page.getByRole("button", { name: `Explore as ${role}` }).click();
  await expect(
    page.getByRole("heading", { name: "Virtual machines", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "View alex-dev details", exact: true }),
  ).toBeVisible();
}

test("members see only assigned VMs, search, reboot, and open an honest demo console", async ({
  page,
}) => {
  await signIn(page, "member");
  await expect(
    page.getByRole("button", { name: "View shared-storage details", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Members/ })).toHaveCount(0);
  await page
    .getByRole("textbox", { name: "Search virtual machines" })
    .fill("missing");
  await expect(page.getByText("No matching machines")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByRole("button", { name: "Actions for alex-dev" }).click();
  await page.getByRole("button", { name: "Reboot", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText(
    "Active connections will disconnect",
  );
  await page.getByRole("button", { name: "Reboot VM", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Reboot requested");
  await expect(page.getByRole("status")).toContainText("reboot completed", {
    timeout: 20000,
  });
  await page.getByRole("button", { name: "Open alex-dev console" }).click();
  await expect(page.getByRole("dialog")).toContainText(
    "No live console in demo mode",
  );
  await page.getByRole("button", { name: "Close dialog" }).click();
});

test("administrators can create a member and persist VM permissions", async ({
  page,
}) => {
  await signIn(page, "administrator");
  await page.screenshot({
    path: "/tmp/proxdesk-desktop.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: /^Members/ }).click();
  await page.getByRole("button", { name: "Add member" }).click();
  await page.getByLabel("Full name").fill("Test Researcher");
  await page.getByLabel("Email address").fill("researcher@example.com");
  await page.getByLabel("Initial password").fill("test-researcher-pass");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Add member" })
    .click();
  const member = page
    .getByRole("row")
    .filter({ hasText: "researcher@example.com" });
  await member.getByRole("button", { name: "Manage access" }).click();
  const machine = page.getByRole("group", { name: "alex-dev" });
  await machine.getByLabel("View status").check();
  await machine.getByLabel("Reboot", { exact: true }).check();
  await machine.getByLabel("Console", { exact: true }).check();
  await page.getByRole("button", { name: "Save access" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(member).toContainText("1 machines");
  await member.getByRole("button", { name: "Manage access" }).click();
  await expect(
    page
      .getByRole("group", { name: "alex-dev" })
      .getByLabel("Console", { exact: true }),
  ).toBeChecked();
  await page.getByRole("button", { name: "Close dialog" }).click();
});

test("member layout fits a phone without page overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "member");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: "/tmp/proxdesk-mobile.png",
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "View alex-dev details", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toContainText("Your permissions");
  await page.getByRole("button", { name: "Close machine details" }).click();
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("button", { name: "Chat accounts" }).click();
  await expect(page.getByRole("dialog")).toContainText("Chat accounts");
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.getByRole("button", { name: "Account menu" }).click();
  await expect(page.getByRole("button", { name: "Change password" })).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: "/tmp/proxdesk-account-menu-mobile.png" });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(
    page.getByRole("heading", { name: "Your workspace" }),
  ).toBeVisible();
});

test("noVNC negotiates an RFB session and renders the console canvas", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page, "member");
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  await page.route("**/api/vms/104/console", (route) =>
    route.fulfill({
      json: {
        demo: false,
        path: `ws://127.0.0.1:${port}`,
        password: "test-vnc-password",
      },
    }),
  );
  server.on("connection", (ws) => {
    let stage = 0;
    ws.send(Buffer.from("RFB 003.008\n"));
    ws.on("message", () => {
      if (stage === 0) {
        stage++;
        ws.send(Buffer.from([1, 1]));
      } else if (stage === 1) {
        stage++;
        ws.send(Buffer.alloc(4));
      } else if (stage === 2) {
        stage++;
        const name = Buffer.from("Test VM");
        const init = Buffer.alloc(24 + name.length);
        init.writeUInt16BE(640, 0);
        init.writeUInt16BE(400, 2);
        init[4] = 32;
        init[5] = 24;
        init[7] = 1;
        init.writeUInt16BE(255, 8);
        init.writeUInt16BE(255, 10);
        init.writeUInt16BE(255, 12);
        init[14] = 16;
        init[15] = 8;
        init.writeUInt32BE(name.length, 20);
        name.copy(init, 24);
        ws.send(init);
      }
    });
  });
  try {
    await page.getByRole("button", { name: "Open alex-dev console" }).click();
    await expect(page.getByRole("dialog")).toContainText("Connected");
    await expect(page.getByRole("dialog").locator("canvas")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Ctrl · Alt · Del" }),
    ).toBeEnabled();
    expect(errors).toEqual([]);
  } finally {
    for (const socket of server.clients) socket.terminate();
    server.close();
  }
});

test("administrators link chat members and create chat-only members", async ({
  page,
}) => {
  await signIn(page, "administrator");
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await expect(page.getByText("Demo directory")).toBeVisible();
  await expect(
    page.getByLabel("Account for Alex Chen").locator("option:checked"),
  ).toHaveText("Alex Chen · alex@example.com");
  await page.screenshot({ path: "/tmp/proxdesk-chat.png", fullPage: true });
  await page
    .getByLabel("Account for Maya Patel")
    .selectOption({ label: "Maya Patel · maya@example.com" });
  await expect(page.getByRole("status")).toContainText(
    "Maya Patel linked to Maya Patel",
  );
  await page.reload();
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await expect(
    page.getByLabel("Account for Maya Patel").locator("option:checked"),
  ).toHaveText("Maya Patel · maya@example.com");
  await page.getByRole("button", { name: "Unlink Maya Patel" }).click();
  await expect(
    page.getByLabel("Account for Maya Patel").locator("option:checked"),
  ).toHaveText("Not linked");
  await page
    .getByRole("row")
    .filter({ hasText: "@maya" })
    .getByRole("button", { name: "Create chat-only member" })
    .click();
  await expect(page.getByRole("status")).toContainText(
    "added as a chat-only member",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: "/tmp/proxdesk-chat-mobile.png", fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });

  await page.getByRole("button", { name: /^Members/ }).click();
  const chatOnly = page
    .getByRole("row")
    .filter({ hasText: "Maya Patel" })
    .filter({ hasText: "Chat only" });
  await expect(chatOnly).toContainText("0 machines");
  await chatOnly.getByRole("button", { name: "Manage access" }).click();
  await page
    .getByRole("group", { name: "maya-research" })
    .getByLabel("Reboot", { exact: true })
    .check();
  await page.getByRole("button", { name: "Save access" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(chatOnly).toContainText("1 machines");

  await chatOnly.getByRole("button", { name: "Manage access" }).click();
  await page.getByRole("button", { name: "Delete member" }).click();
  await expect(page.getByRole("dialog")).toContainText("This cannot be undone");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Delete member" })
    .click();
  await expect(page.getByRole("status")).toContainText("Maya Patel deleted");
  await expect(chatOnly).toHaveCount(0);
  const self = page.getByRole("row").filter({ hasText: "admin@example.com" });
  await self.getByRole("button", { name: "Manage access" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete member" })).toHaveCount(0);
  await page.getByRole("button", { name: "Close dialog" }).click();
});

/** Mentions the demo bot as a chat user and returns its private or thread reply. */
async function mention(request: APIRequestContext, userRef: string, text: string) {
  const headers = { origin: "http://localhost:3100" };
  await request.post("/api/auth/demo", { data: { role: "admin" }, headers });
  const response = await request.post("/api/demo/chat", {
    data: { userRef, text },
    headers,
  });
  return (await response.json()).messages[0].text as string;
}
async function linkPath(request: APIRequestContext, userRef: string) {
  const text = await mention(request, userRef, "link");
  return new URL(text.match(/<(http[^|>]+)\|/)![1]).pathname;
}
async function expectFitsPhone(page: Page, screenshot: string) {
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  ).toBe(true);
  await page.screenshot({ path: `/tmp/proxdesk-${screenshot}-mobile.png`, fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: `/tmp/proxdesk-${screenshot}.png`, fullPage: true });
}

test("a chat user creates an account, requests a VM, and gets it", async ({
  page,
  request,
  browser,
}) => {
  await page.goto(await linkPath(request, "U0DEMOPRIYA"));
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await expect(page.getByLabel("Email address")).toHaveValue("priya@example.com");
  await page.getByLabel("Password", { exact: true }).fill("a-long-password-1");
  await page.getByLabel(/VM you need/).fill("maya-research");
  await expectFitsPhone(page, "signup");
  await page.getByRole("button", { name: "Create account" }).click();
  const own = page.getByRole("region", { name: "Your VM requests" });
  await expect(own).toContainText("maya-research");
  await expect(page).toHaveURL("/");
  await expect(page.getByText("No machines assigned")).toBeVisible();
  await expectFitsPhone(page, "requested");
  await page.getByRole("button", { name: "Request a VM" }).click();
  await page.getByLabel("VM you need").fill("a GPU box");
  await page.getByRole("button", { name: "Send request" }).click();
  await expect(own).toContainText("a GPU box");
  await page.getByRole("button", { name: "Withdraw request for a GPU box" }).click();
  await expect(own).not.toContainText("a GPU box");

  const admin = await (await browser.newContext()).newPage();
  await signIn(admin, "administrator");
  await admin.getByRole("button", { name: /^Members/ }).click();
  await expect(admin.getByRole("region", { name: "VM requests" })).toContainText(
    "priya@example.com",
  );
  await expectFitsPhone(admin, "requests");
  await admin.getByRole("button", { name: "Review request from Priya Nair" }).click();
  await expect(admin.getByLabel("VM to give")).toHaveValue("132");
  await expectFitsPhone(admin, "review");
  await admin.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(admin.getByRole("status")).toContainText("Access granted to Priya Nair");
  await expect(admin.getByRole("region", { name: "VM requests" })).toHaveCount(0);

  await expect(
    page.getByRole("button", { name: "View maya-research details" }),
  ).toBeVisible();
  await expect(own).toHaveCount(0);
});

test("a chat-only member made administrator is told so; a registered admin links instead", async ({
  page,
  request,
}) => {
  await signIn(page, "administrator");
  await page.getByRole("button", { name: /^Members/ }).click();
  await page
    .getByRole("row")
    .filter({ hasText: "Sam Rivera" })
    .getByRole("button", { name: "Manage access" })
    .click();
  await page.getByLabel("Role").selectOption("admin");
  await expect(page.getByRole("dialog")).toContainText("create their account");
  await page.getByRole("button", { name: "Save access" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.context().clearCookies();

  const path = await linkPath(request, "U0DEMOSAM");
  await page.goto(path);
  await expect(page.getByRole("note")).toContainText("You have been made an administrator");
  await expect(page.getByLabel(/VM you need/)).toHaveCount(0);
  await page.screenshot({ path: "/tmp/proxdesk-signup-admin.png", fullPage: true });

  await page.getByRole("button", { name: "I am a registered admin" }).click();
  await expect(page.getByText("Sign in to link your chat account.")).toBeVisible();
  await page.getByRole("button", { name: "Create a new account instead" }).click();
  await page.getByRole("button", { name: "I am a registered admin" }).click();
  await page.getByLabel("Email address").fill("admin@example.com");
  await page.getByLabel("Password").fill("demo-proxdesk");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByText("Link Slack user @sam (ID U0DEMOSAM) to your account?", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByRole("note")).toContainText(
    "Only confirm if you just asked the bot for this link yourself.",
  );
  await expect(page.getByText("becomes part of your account")).toBeVisible();
  await expectFitsPhone(page, "link");
  await page.getByRole("button", { name: "Link account" }).click();
  await expect(
    page.getByText(
      "Slack user @sam (ID U0DEMOSAM) is linked to your account. Mention the bot in Slack to manage your VMs.",
      { exact: true },
    ),
  ).toBeVisible();
  await page.getByRole("link", { name: "Continue to Proxdesk" }).click();
  await page.getByRole("button", { name: /^Members/ }).click();
  await expect(page.getByRole("row").filter({ hasText: "admin@example.com" })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: "Sam Rivera" })).toHaveCount(0);

  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("button", { name: "Chat accounts" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Unlink Sam Rivera" }).click();
  await expect(dialog).not.toContainText("Sam Rivera");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await page.goto(path);
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(
    "This link is invalid or has expired",
  );
  await page.context().clearCookies();
  await page.goto(path);
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "Ask the bot for a new one",
  );
});

test("members have no Settings page", async ({ page }) => {
  await signIn(page, "member");
  await expect(page.getByRole("banner")).toContainText("Proxdesk");
  await expect(
    page.getByRole("button", { name: "Settings", exact: true }),
  ).toHaveCount(0);
});

test("administrators rename the workspace, limit the managed VMs, and back up", async ({
  page,
}) => {
  await signIn(page, "administrator");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.getByText("4 simulated VMs in scope")).toBeVisible();

  await page.getByLabel("Workspace name").fill("Research Lab");
  await page.getByRole("button", { name: "Save workspace" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Workspace settings saved",
  );
  await expect(page.getByRole("banner")).toContainText("Research Lab");
  await expect(page).toHaveTitle(/Research Lab/);

  await page.getByLabel("Managed VMs").selectOption("pool");
  await page.getByLabel("Pool", { exact: true }).fill("research");
  await page.getByRole("button", { name: "Save workspace" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Workspace settings saved",
  );
  await page.getByRole("button", { name: "Run check" }).click();
  await expect(page.getByText("1 simulated VM in scope")).toBeVisible();

  await page.getByRole("button", { name: "Back up now" }).click();
  await expect(page.getByRole("status")).toContainText("Backup created");
  await expect(
    page.getByRole("table", { name: "Backup files" }).getByRole("row").nth(1),
  ).toContainText(/proxdesk-.*\.sqlite/);
  await page.screenshot({ path: "/tmp/proxdesk-settings.png", fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: "/tmp/proxdesk-settings-mobile.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 1440, height: 1000 });

  await page.getByRole("button", { name: /^Virtual machines/ }).click();
  await expect(
    page.getByRole("button", { name: "View maya-research details" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "View alex-dev details" }),
  ).toHaveCount(0);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByLabel("Managed VMs").selectOption("all");
  await page.getByLabel("Workspace name").fill("Proxdesk");
  await page.getByRole("button", { name: "Save workspace" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Workspace settings saved",
  );
});
