// Exercises browser UX against deterministic API contracts, including approval boundaries, replay and narrow screens.
import { test, expect, type Page } from "@playwright/test";
const sid = "11111111-2222-4333-8444-555555555555",
  rid = "22222222-2222-4333-8444-555555555555";
const reviewId = "33333333-2222-4333-8444-555555555555",
  pubId = "44444444-2222-4333-8444-555555555555";
async function fixture(
  page: Page,
  options: {
    running?: boolean;
    question?: boolean;
    empty?: boolean;
    development?: boolean;
    issueNumber?: number;
    draft?: { title: string; body: string; push?: boolean };
  } = {},
) {
  const session = {
    id: sid,
    title: "Fix the parser edge case",
    repository: {
      fullName: "tanis/zuse-code",
      baseBranch: "main",
      taskBranch: `zuse/${sid}`,
      installationId: 7,
      issueNumber: options.issueNumber,
    },
    workspace_ref: "fixture",
    model_config: { model: "coding-model" },
    status: "ready",
    checkpoint_id: "checkpoint-1",
    updated_at: new Date().toISOString(),
  };
  const run = {
    id: rid,
    instruction: "Fix the parser edge case and run the tests.",
    status: options.question
      ? "waiting_for_user"
      : options.running
        ? "running"
        : "completed",
    created_at: new Date().toISOString(),
  };
  const review = {
    draft: options.draft,
    id: reviewId,
    checkpoint_id: "checkpoint-1",
    revision: "a".repeat(64),
    summary: "1 changed file: parser.ts",
    files: [
      {
        path: "parser.ts",
        status: "M",
        additions: 1,
        deletions: 1,
        binary: false,
      },
    ],
    agentReport: "Fixed the empty-input case.",
    verification: {
      note: "Recorded commands, not a new test run.",
      commands: [
        { command: "npm test", toolError: false, output: "3 tests passed" },
      ],
    },
  };
  const patch =
    "diff --git a/parser.ts b/parser.ts\n--- a/parser.ts\n+++ b/parser.ts\n@@ -1 +1 @@\n-return input.trim();\n+return input?.trim() ?? '';\n";
  const events = [
    {
      sequence: "1",
      type: "assistant.delta",
      payload: { text: "I found an empty-input case. " },
    },
    {
      sequence: "2",
      type: "tool.started",
      payload: { id: "tool1", name: options.draft ? "preparePullRequest" : "bash", target: options.draft?.push ? "direct push" : undefined },
    },
    {
      sequence: "3",
      type: "tool.completed",
      payload: {
        id: "tool1",
        name: options.draft ? "preparePullRequest" : "bash",
        text: "3 tests passed",
        isError: false,
      },
    },
    {
      sequence: "4",
      type: "assistant.delta",
      payload: { text: "The fix is saved and the tests passed." },
    },
  ];
  const question = {
    id: "q1",
    run_id: rid,
    question: "Should empty input return an empty string?",
    options: ["Yes, use an empty string", "Throw an error"],
    status: "pending",
  };
  const state = {
    sessions: options.empty ? [] : [session],
    runs: options.empty ? [] : [run],
    reviews: [] as { id: string; checkpoint_id: string }[],
    builds: 0,
    publications: [] as any[],
    approvals: [] as any[],
    creates: [] as any[],
    answers: [] as any[],
    authenticated: !options.development,
    streamCalls: 0,
  };
  await page.route(
    /^https?:\/\/[^/]+\/(auth|models|usage|workspaces|sessions|runs|questions|reviews|publications|github)(\/|\?|$)/,
    async (route) => {
      const req = route.request(),
        url = new URL(req.url()),
        path = url.pathname,
        method = req.method();
      let data: unknown = undefined;
      const body = () => req.postDataJSON();
      if (path === "/auth/config")
        data = { mode: options.development ? "development" : "github" };
      else if (path === "/auth/me") {
        if (
          !state.authenticated &&
          req.headers().authorization !== `Bearer ${"d".repeat(40)}`
        )
          return route.fulfill({
            status: 401,
            json: { error: "Authentication required." },
          });
        state.authenticated = true;
        data = options.development
          ? { id: "dev", development: true }
          : { id: "owner", github: { login: "tanis" } };
      } else if (path === "/auth/logout") return route.fulfill({ status: 204 });
      else if (path === "/models")
        data = [{ id: "coding-model", name: "coding-model" }];
      else if (path === "/usage")
        data = {
          percentUsed: { hourly: 7, weekly: 2 },
          resets: {
            hourly: new Date(Date.now() + 3600000).toISOString(),
            weekly: new Date(Date.now() + 86400000).toISOString(),
          },
          storedBytes: 24000,
        };
      else if (path === "/workspaces") data = [{ id: "fixture" }];
      else if (path === "/github/installations")
        data = { installations: [{ id: 7, account: "tanis" }], nextPage: null };
      else if (path === "/github/installations/7/repositories")
        data = {
          repositories: [
            {
              id: 1,
              fullName: "tanis/zuse-code",
              defaultBranch: "main",
              private: true,
            },
          ],
          nextPage: null,
        };
      else if (path === "/github/issues")
        data = { issues: [{ number: 42, title: "Parser bug" }], nextPage: null };
      else if (path === "/github/branches")
        data = {
          branches: [{ name: "main" }, { name: "develop" }],
          nextPage: null,
        };
      else if (path === "/sessions" && method === "POST") {
        state.creates.push(body());
        state.sessions = [session];
        data = options.issueNumber ? { ...session, issueContext: "Parser fails on empty input" } : session;
      } else if (path === "/sessions") data = state.sessions;
      else if (path === `/sessions/${sid}` && method === "PATCH") {
        session.title = body().title;
        data = session;
      } else if (path === `/sessions/${sid}` && method === "DELETE") {
        state.sessions = [];
        return route.fulfill({ status: 204 });
      } else if (path === `/sessions/${sid}`) data = session;
      else if (path.endsWith("/runs") && method === "POST") {
        state.runs = [
          { ...run, instruction: body().instruction, status: "queued" },
        ];
        data = { run_id: rid };
      } else if (path === `/sessions/${sid}/runs`) data = state.runs;
      else if (path === `/sessions/${sid}/questions`)
        data = options.question ? [question] : [];
      else if (path === "/questions/q1/answer") {
        state.answers.push(body());
        question.status = "answered";
        data = { run_id: rid };
        run.status = "continued";
      } else if (path === `/runs/${rid}/cancel`) {
        run.status = "cancelled";
        question.status = "cancelled";
        data = { status: "cancellation_requested" };
      } else if (path === `/runs/${rid}/events`) {
        const filtered = events.filter(
          (e) =>
            Number(e.sequence) > Number(url.searchParams.get("after") ?? 0),
        );
        if (req.headers().accept === "text/event-stream") {
          state.streamCalls++;
          // Duplicate delivery deliberately verifies sequence-based de-duplication in the browser.
          return route.fulfill({
            contentType: "text/event-stream",
            body: [...filtered, ...filtered]
              .map(
                (event) =>
                  `id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`,
              )
              .join(""),
          });
        }
        data = filtered;
      } else if (path === `/sessions/${sid}/reviews` && method === "POST") {
        state.builds++;
        state.reviews = [{ id: reviewId, checkpoint_id: review.checkpoint_id }];
        data = review;
      } else if (path === `/sessions/${sid}/reviews`) data = state.reviews;
      else if (path === `/reviews/${reviewId}/patch`)
        return route.fulfill({ contentType: "text/x-patch", body: patch });
      else if (path === `/reviews/${reviewId}`) data = review;
      else if (path === `/reviews/${reviewId}/publish-plan`) {
        const input = body();
        data = {
          id: pubId,
          review_id: reviewId,
          approval_hash: "b".repeat(64),
          status: "awaiting_approval",
          plan: {
            ...input,
            destination:
              input.mode === "fork"
                ? `tanis/${input.forkName}`
                : "tanis/zuse-code",
            upstream: "tanis/zuse-code",
            branch: input.push ? "main" : `zuse/${sid}`,
            baseBranch: "main",
            expectedHead: input.push ? "f".repeat(40) : null,
            createFork: input.mode === "fork",
            workflows: false,
          },
        };
        state.publications = [data];
      } else if (path === `/sessions/${sid}/publications`)
        data = state.publications;
      else if (path === `/publications/${pubId}/approve`) {
        state.approvals.push(body());
        state.publications[0].status = "succeeded";
        if (!state.publications[0].plan.push) state.publications[0].pr_url =
          "https://github.com/tanis/zuse-code/pull/1";
        data = { publication_id: pubId };
      } else
        return route.fulfill({
          status: 404,
          json: { error: `Unexpected test endpoint: ${method} ${path}` },
        });
      return route.fulfill({ json: data });
    },
  );
  return state;
}
test("repository selection creates the correct independent session and starts the task", async ({
  page,
}, info) => {
  const state = await fixture(page, { empty: true });
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "What are we building?" }),
  ).toBeVisible();
  await page.getByLabel("GitHub connection").selectOption("7");
  await page
    .getByRole("combobox", { name: "Repository", exact: true })
    .selectOption("tanis/zuse-code");
  await page.getByRole("button", { name: "Load branches" }).click();
  await page
    .getByRole("combobox", { name: "Branch", exact: true })
    .selectOption("develop");
  await page.getByLabel("Task instruction").fill("Fix the parser edge case");
  await page.screenshot({ path: info.outputPath("home.png"), fullPage: true });
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page).toHaveURL(`/chat/${sid}`);
  expect(state.creates).toEqual([
    {
      title: "Fix the parser edge case",
      repository: {
        fullName: "tanis/zuse-code",
        branch: "develop",
        installationId: 7,
      },
    },
  ]);
  await expect(
    page.getByRole("heading", { name: "Fix the parser edge case" }),
  ).toBeVisible();
});
test("GitHub issue selection starts a fix without a typed prompt", async ({ page }) => {
  const state = await fixture(page, { empty: true, issueNumber: 42 });
  await page.goto("/");
  await page.getByLabel("GitHub connection").selectOption("7");
  await page.getByRole("combobox", { name: "Repository", exact: true }).selectOption("tanis/zuse-code");
  await page.getByRole("button", { name: "Load branches" }).click();
  await page.getByRole("button", { name: "Choose GitHub issue" }).click();
  await page.getByRole("combobox", { name: "GitHub issue", exact: true }).selectOption("42");
  await page.getByRole("button", { name: "Fix with Zuse" }).click();
  await expect(page.getByRole("link", { name: "#42" })).toHaveAttribute("href", "https://github.com/tanis/zuse-code/issues/42");
  expect(state.creates[0]).toMatchObject({ repository: { issueNumber: 42 } });
  await expect.poll(() => state.runs[0]?.instruction).toMatch(/Fix GitHub issue #42.*\n\nParser fails on empty input/);
});
test("a linked issue opens in a resizable PR pane alongside usable chat", async ({ page }, info) => {
  const state = await fixture(page, { issueNumber: 42 });
  await page.goto(`/chat/${sid}`);
  await page.getByLabel("Message Zuse").fill("Follow-up");
  await page.getByRole("button", { name: "Create PR" }).click();
  await expect(page.getByLabel("Description")).toHaveValue(/Fixes #42$/);
  const review = page.getByRole("complementary", { name: "Review changes" });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const chat = (await page.getByRole("main").boundingBox())!;
  const pane = (await review.boundingBox())!;
  expect(pane.x).toBeCloseTo(chat.x + chat.width, 0);
  expect(pane.height).toBe(chat.height);
  await page.screenshot({ path: info.outputPath("split-pr.png") });
  const divider = page.getByRole("separator", { name: "Resize chat and review" });
  await divider.press("ArrowLeft");
  expect((await review.boundingBox())!.width).toBeGreaterThan(pane.width);
  await page.mouse.move((await review.boundingBox())!.x, 300);
  await page.mouse.down();
  await page.mouse.move(pane.x + 75, 300);
  await page.mouse.up();
  expect((await review.boundingBox())!.width).toBeLessThan(pane.width);
  await expect(page.getByLabel("Message Zuse")).toHaveValue("Follow-up");
  await page.getByLabel("Message Zuse").fill("Updated while reviewing");
  await review.getByLabel("PR title").fill("Edited title");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(review.getByLabel("Code diff")).toBeVisible();
  await page.getByRole("button", { name: "Create PR" }).click();
  await expect(review.getByLabel("PR title")).toHaveValue("Edited title");
  await page.keyboard.press("Escape");
  await expect(review).toHaveCount(0);
  await expect(page.getByLabel("Message Zuse")).toHaveValue("Updated while reviewing");
  await expect(page).toHaveURL(`/chat/${sid}`);
  expect(state.builds).toBe(1);
  expect(state.publications).toHaveLength(0);
});
test("a checked PR draft survives reload without carrying fork consent or approval", async ({ page }) => {
  const state = await fixture(page);
  await page.goto(`/chat/${sid}`);
  await page.getByRole("button", { name: "Create PR" }).click();
  await page.getByLabel("PR title").fill("Handle input safely");
  await page.getByLabel("Publish through").selectOption("fork");
  await page.getByLabel("Fork repository name").fill("fork-test");
  await page.getByRole("button", { name: "Review PR", exact: true }).click();
  await page.getByRole("checkbox").check();
  await page.reload();
  await page.getByRole("button", { name: "Create PR" }).click();
  await expect(page.getByLabel("PR title")).toHaveValue("Handle input safely");
  await expect(page.getByLabel("Fork repository name")).toHaveValue("fork-test");
  await page.getByRole("button", { name: "Review PR", exact: true }).click();
  await expect(page.getByRole("checkbox")).not.toBeChecked();
  await expect(page.getByRole("button", { name: "Approve & create PR" })).toBeDisabled();
  expect(state.builds).toBe(1);
  expect(state.approvals).toHaveLength(0);
});
test("agent direct push requires explicit approval of the base branch", async ({ page }) => {
  const state = await fixture(page, { draft: { title: "Fix inputs", body: "Parser changes", push: true } });
  await page.goto("/chat/" + sid);
  await page.getByRole("button", { name: "Review direct push" }).click();
  await expect(page.getByLabel("Publish as")).toHaveValue("push");
  await page.getByRole("button", { name: "Review push" }).click();
  const approve = page.getByRole("button", { name: "Approve & push to main" });
  await expect(approve).toBeVisible();
  expect(state.approvals).toHaveLength(0);
  await approve.click();
  await expect.poll(() => state.approvals.length).toBe(1);
  await expect(page.getByRole("link", { name: "Open PR" })).toHaveCount(0);
});

test("an agent draft opens inline on mobile and a newer checkpoint blocks approval", async ({ page }, info) => {
  const draft = { title: "Handle empty parser inputs", body: "Returns an empty string." };
  const state = await fixture(page, { draft });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/chat/${sid}`);
  await page.getByRole("button", { name: "Review PR draft" }).click();
  await expect(page.getByLabel("PR title")).toHaveValue(draft.title);
  await expect(page.getByLabel("Description")).toHaveValue(draft.body);
  await expect(page.getByLabel("Message Zuse")).toBeInViewport();
  await expect(page.getByLabel("Review changes")).toContainText(`main ← zuse/${sid}`);
  await page.screenshot({ path: info.outputPath("inline-pr.png") });
  await page.getByRole("button", { name: "Review PR", exact: true }).click();
  const approve = page.getByRole("button", { name: "Approve & create PR" });
  await expect(approve).toBeEnabled();
  state.sessions[0]!.checkpoint_id = "checkpoint-2";
  await expect(approve).toBeDisabled();
  await expect(page.getByRole("button", { name: "Refresh review" })).toBeVisible();
  expect(state.approvals).toHaveLength(0);
});
test("switching to public while repositories load releases the branch button", async ({ page }) => {
  await fixture(page, { empty: true });
  const url = "**/github/installations/7/repositories?**";
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route(url, async (route) => {
    await pending;
    await route.fallback();
  });
  await page.goto("/");
  const connection = page.getByLabel("GitHub connection");
  const started = page.waitForRequest(url);
  await connection.selectOption("7");
  await started;
  await connection.selectOption("");
  release();
  await page.getByPlaceholder("owner/repository or GitHub URL").fill("tanis/public");
  await page.getByRole("button", { name: "Load branches" }).click();
  await expect(page.getByRole("combobox", { name: "Branch", exact: true })).toHaveValue("main");
});

test("changing repositories cancels stale branch results", async ({ page }) => {
  await fixture(page, { empty: true });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const url = "**/github/branches?**";
  await page.route(url, async (route) => {
    if (!route.request().url().includes("old-repo")) return route.fallback();
    await pending;
    await route.fulfill({ json: { branches: [{ name: "obsolete" }], nextPage: null } });
  });
  await page.goto("/");
  const repo = page.getByPlaceholder("owner/repository or GitHub URL");
  const load = page.getByRole("button", { name: "Load branches" });
  await repo.fill("tanis/old-repo");
  const started = page.waitForRequest(url);
  await load.click();
  const stale = await started;
  await repo.fill("tanis/new-repo");
  await expect(load).toBeEnabled();
  await load.click();
  const branch = page.getByRole("combobox", { name: "Branch", exact: true });
  await expect(branch).toHaveValue("main");
  release();
  expect(await stale.response()).toBeNull();
  await expect(branch).toHaveValue("main");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("branded new-task form supports public repositories and narrow screens", async ({
  page,
}, info) => {
  await fixture(page);
  await page.goto("/");
  const brand = page.locator(".sidebar .brand-logo");
  await expect(brand).toBeVisible();
  await expect
    .poll(() => brand.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
  await page
    .getByRole("textbox", { name: "Repository", exact: true })
    .fill("https://github.com/tanis/zuse-code");
  await page.getByRole("button", { name: "Load branches" }).click();
  await expect(
    page.getByRole("combobox", { name: "Branch", exact: true }),
  ).toHaveValue("main");
  const start = page.getByRole("button", { name: "Start session" });
  await expect(start).toBeEnabled();
  await page.screenshot({
    path: info.outputPath("desktop-home.png"),
    fullPage: true,
    animations: "disabled",
  });

  for (const viewport of [
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
    { width: 320, height: 740 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(
      page.getByRole("heading", { name: "What are we building?" }),
    ).toBeVisible();
    await start.scrollIntoViewIfNeeded();
    const bounds = await start.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
    expect(
      await page.evaluate(() => {
        const home = document.querySelector(".home")!;
        return (
          document.documentElement.scrollWidth <= innerWidth &&
          home.scrollWidth <= home.clientWidth
        );
      }),
    ).toBe(true);
    if (viewport.width === 390) {
      await expect(page.locator(".sidebar")).toBeHidden();
      await page.screenshot({
        path: info.outputPath("mobile-home.png"),
        fullPage: true,
        animations: "disabled",
      });
    }
  }
  const menu = page.getByRole("button", { name: "Toggle sessions" });
  await menu.click();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await expect(brand).toBeVisible();
  await page
    .getByRole("button", { name: "Close sidebar" })
    .click({ position: { x: 310, y: 350 } });
  await expect(menu).toHaveAttribute("aria-expanded", "false");
});

test("drawer follows a drag, reverses with the pointer, and returns keyboard focus", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await page.goto("/");
  const menu = page.getByRole("button", { name: "Toggle sessions" });
  const drawer = page.locator(".sidebar");
  const grip = page.locator(".drawer-drag-zone");
  await menu.click();
  await expect(
    page.getByRole("button", { name: "Close sessions" }),
  ).toBeFocused();
  await expect
    .poll(() => drawer.evaluate((element) => element.getBoundingClientRect().x))
    .toBeGreaterThan(-0.5);
  const bounds = (await grip.boundingBox())!;
  const x = bounds.x + bounds.width / 2,
    y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 90, y, { steps: 6 });
  expect(
    await drawer.evaluate((element) => element.getBoundingClientRect().x),
  ).toBeCloseTo(-90, 0);
  await page.mouse.move(x - 30, y, { steps: 4 });
  expect(
    await drawer.evaluate((element) => element.getBoundingClientRect().x),
  ).toBeCloseTo(-30, 0);
  await page.mouse.up();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(() => drawer.evaluate((element) => element.getBoundingClientRect().x))
    .toBeGreaterThan(-0.5);
  await page.screenshot({
    path: info.outputPath("mobile-drawer.png"),
    fullPage: true,
  });
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(page.locator(".workspace")).not.toHaveAttribute("inert");
  await expect(menu).toBeFocused();

  await menu.click();
  await expect
    .poll(() => drawer.evaluate((element) => element.getBoundingClientRect().x))
    .toBeGreaterThan(-0.5);
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("button", { name: "Sign out" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "Close sessions" }),
  ).toBeFocused();
  const next = (await grip.boundingBox())!;
  await page.mouse.move(next.x + next.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(next.x - 190, y, { steps: 8 });
  await page.mouse.up();
  await expect(drawer).toBeHidden();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
});

test("motion, transparency and contrast preferences keep the drawer usable", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const client = await page.context().newCDPSession(page);
  await client.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-reduced-motion", value: "reduce" },
      { name: "prefers-reduced-transparency", value: "reduce" },
      { name: "prefers-contrast", value: "more" },
    ],
  });
  await fixture(page);
  await page.goto("/");
  const menu = page.getByRole("button", { name: "Toggle sessions" });
  await menu.click();
  const drawer = page.locator(".sidebar");
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveCSS("backdrop-filter", "none");
  expect(
    await drawer.evaluate((element) => element.getBoundingClientRect().x),
  ).toBe(0);
  await expect(page.locator(".workspace")).toHaveAttribute("inert");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(menu).toBeFocused();
  await page.screenshot({
    path: info.outputPath("accessible-home.png"),
    fullPage: true,
  });
});

test("new-task form reflows with enlarged system text", async ({
  page,
}, info) => {
  await fixture(page);
  await page.goto("/");
  await page.getByRole("heading", { name: "What are we building?" }).waitFor();
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 960 });
    expect(
      await page
        .locator(".home")
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true);
    await page
      .getByRole("button", { name: "Start session" })
      .scrollIntoViewIfNeeded();
    const bounds = (await page
      .getByRole("button", { name: "Start session" })
      .boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
  }
  await page.screenshot({
    path: info.outputPath("large-text-home.png"),
    fullPage: true,
  });
});

test("keyboard drawer commands settle immediately without animated feedback", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await page.goto("/");
  const menu = page.getByRole("button", { name: "Toggle sessions" });
  await menu.focus();
  await page.keyboard.press("Enter");
  expect(
    await page
      .locator(".sidebar")
      .evaluate((element) => element.getBoundingClientRect().x),
  ).toBe(0);
  await expect(page.locator("html")).toHaveAttribute("data-input", "keyboard");
  await expect(page.getByRole("button", { name: "Close sessions" })).toHaveCSS(
    "transition-duration",
    "0s",
  );
  await page.keyboard.press("Escape");
  expect(await page.locator(".sidebar").getAttribute("data-present")).toBe(
    "false",
  );
  await expect(menu).toBeFocused();
});

test("loading labels keep source and task controls in place", async ({
  page,
}) => {
  await fixture(page, { empty: true });
  let branchesReady!: () => void, sessionReady!: () => void;
  const branchesGate = new Promise<void>((resolve) => {
    branchesReady = resolve;
  });
  const sessionGate = new Promise<void>((resolve) => {
    sessionReady = resolve;
  });
  await page.route("**/github/branches?**", async (route) => {
    await branchesGate;
    await route.fallback();
  });
  await page.route("**/sessions", async (route) => {
    if (route.request().method() === "POST") await sessionGate;
    await route.fallback();
  });
  await page.goto("/");
  await page
    .getByRole("textbox", { name: "Repository", exact: true })
    .fill("tanis/zuse-code");
  const load = page.locator(".load-branches");
  // Layout width excludes the intentional transform used for press feedback.
  const before = await load.evaluate((element) => (element as HTMLElement).offsetWidth);
  const sourceBefore = (await page
    .locator(".repository-row .source-control")
    .boundingBox())!;
  await load.click();
  await expect(load).toHaveAttribute("aria-busy", "true");
  expect(await load.evaluate((element) => (element as HTMLElement).offsetWidth)).toBe(before);
  expect(
    (await page.locator(".repository-row .source-control").boundingBox())!
      .width,
  ).toBeCloseTo(sourceBefore.width, 1);
  branchesReady();
  await expect(
    page.getByRole("combobox", { name: "Branch", exact: true }),
  ).toHaveValue("main");
  const start = page.locator(".start-task");
  await expect(start).toBeEnabled();
  const startBefore = await start.evaluate((element) => (element as HTMLElement).offsetWidth);
  await start.click();
  await expect(start).toHaveAttribute("aria-busy", "true");
  expect(await start.evaluate((element) => (element as HTMLElement).offsetWidth)).toBe(
    startBefore,
  );
  sessionReady();
  await expect(page).toHaveURL(`/chat/${sid}`);
});

test("tablet touch controls avoid sticky hover and keep session actions reachable", async ({
  browser,
}, info) => {
  const context = await browser.newContext({
    viewport: { width: 820, height: 960 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  try {
    await fixture(page);
    await page.goto("/");
    const newTask = page.getByRole("button", { name: "New task", exact: true });
    await expect(newTask).toBeVisible();
    const color = await newTask.evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    );
    await newTask.tap();
    await expect(newTask).toHaveCSS("background-color", color);
    await page
      .getByRole("button", { name: "Rename Fix the parser edge case" })
      .tap();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("button", { name: "Close dialog" }).tap();
    await page.screenshot({
      path: info.outputPath("tablet-touch.png"),
      fullPage: true,
      animations: "disabled",
    });
  } finally {
    await context.close();
  }
});

test("dragging from inside a dialog to the backdrop does not dismiss it", async ({
  page,
}) => {
  await fixture(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Weekly allowance" }).click();
  const title = page.getByRole("heading", { name: "Usage & limits" });
  await title.hover();
  const bounds = (await title.boundingBox())!;
  await page.mouse.move(bounds.x + 8, bounds.y + 8);
  await page.mouse.down();
  await page.mouse.move(5, 5, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("Connect GitHub navigates in the same tab without relying on a popup", async ({
  page,
}) => {
  await fixture(page, { empty: true });
  await page.route("**/github/connect", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<h1>Install Zuse Code</h1>",
    }),
  );
  await page.goto("/");
  const connect = page.getByRole("link", {
    name: "Connect GitHub",
    exact: true,
  });
  await expect(connect).not.toHaveAttribute("target", "_blank");
  await connect.click();
  await expect(page).toHaveURL("/github/connect");
  await expect(
    page.getByRole("heading", { name: "Install Zuse Code" }),
  ).toBeVisible();
});
test("an existing GitHub cookie bypasses sign-in even with an old development token", async ({
  page,
  context,
}) => {
  await fixture(page, { empty: true });
  await page.addInitScript(() =>
    sessionStorage.setItem(
      "zuse.development.token",
      "obsolete-development-token",
    ),
  );
  await context.addCookies([
    {
      name: "zuse_session",
      value: "test-github-session",
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await page.route("**/auth/me", (route) => {
    const headers = route.request().headers();
    return !headers.authorization &&
      headers.cookie?.includes("zuse_session=test-github-session")
      ? route.fulfill({ json: { id: "owner", github: { login: "tanis" } } })
      : route.fulfill({
          status: 401,
          json: { error: "Authentication required." },
        });
  });
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "What are we building?" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Continue with GitHub" }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(() => sessionStorage.getItem("zuse.development.token")),
  ).toBeNull();
});
test("a GitHub cookie arriving after page load automatically opens the workspace", async ({
  page,
  context,
}) => {
  await fixture(page, { empty: true });
  await page.route("**/auth/me", (route) =>
    route
      .request()
      .headers()
      .cookie?.includes("zuse_session=test-github-session")
      ? route.fulfill({ json: { id: "owner", github: { login: "tanis" } } })
      : route.fulfill({
          status: 401,
          json: { error: "Authentication required." },
        }),
  );
  await page.goto("/");
  await expect(
    page.getByRole("link", { name: "Continue with GitHub" }),
  ).toBeVisible();
  await context.addCookies([
    {
      name: "zuse_session",
      value: "test-github-session",
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await expect(
    page.getByRole("heading", { name: "What are we building?" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Continue with GitHub" }),
  ).toHaveCount(0);
});
test("an existing GitHub session reopens its requested chat directly", async ({
  page,
}) => {
  await fixture(page);
  await page.goto(`/chat/${sid}`);
  await expect(
    page.getByRole("heading", { name: "Fix the parser edge case" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Continue with GitHub" }),
  ).toHaveCount(0);
  await expect(page).toHaveURL(`/chat/${sid}`);
});
test("scrolling up pages through history without moving the reader or losing new turns", async ({ page }) => {
  await fixture(page);
  const turn = (n: number) => ({ id: String(n), instruction: `Turn ${n}`, status: "completed" });
  const runs = Array.from({ length: 41 }, (_, i) => turn(i + 1));
  let fail = true;
  await page.route(`**/sessions/${sid}/runs?*`, async route => {
    const query = new URL(route.request().url()).searchParams;
    const before = query.get("before");
    if (before && fail) {
      fail = false;
      return route.fulfill({ status: 503, json: { error: "Try again" } });
    }
    const end = before ? runs.findIndex(r => r.id === before) : runs.length;
    await route.fulfill({ json: runs.slice(Math.max(0, end - Number(query.get("limit"))), end) });
  });
  const reads = new Set<string>();
  await page.route("**/runs/*/events?*", async route => {
    const url = new URL(route.request().url());
    const id = url.pathname.split("/")[2]!;
    reads.add(id);
    const after = Number(url.searchParams.get("after"));
    const count = id === "1" && !after ? 1000 : 1;
    await route.fulfill({ json: Array.from({ length: count }, (_, i) => ({
      sequence: String(after + i + 1), type: "assistant.delta",
      payload: { text: count === 1 ? `Reply ${id}` : " " },
    })) });
  });
  await page.goto(`/chat/${sid}`);
  await expect(page.getByText("Reply 22", { exact: true })).toBeVisible();
  expect(reads.size).toBe(20);
  const timeline = page.locator(".timeline");
  const top = () => timeline.evaluate(node => { node.scrollTop = 0; });
  await top();
  const retry = page.getByRole("button", { name: /earlier messages. Retry/ });
  await expect(retry).toBeVisible();
  const anchor = page.getByText("Turn 22", { exact: true });
  const y = (await anchor.boundingBox())!.y;
  await retry.click();
  await expect(page.locator(".turn")).toHaveCount(40);
  expect((await anchor.boundingBox())!.y).toBeCloseTo(y, 0);
  runs.push(turn(42));
  await expect(page.getByText("Reply 42")).toBeVisible();
  expect((await anchor.boundingBox())!.y).toBeCloseTo(y, 0);
  await top();
  await expect(page.getByText("Reply 1", { exact: true })).toBeVisible();
  await expect(page.locator(".user-message p")).toHaveText(runs.map(r => r.instruction));
  await expect(page.getByRole("button", { name: "Load earlier messages" })).toHaveCount(0);
});

test("replayed activity stays unique across refresh, reconnect and stopping", async ({
  page,
}) => {
  const state = await fixture(page, { running: true });
  await page.goto(`/chat/${sid}`);
  await expect(
    page.getByText("The fix is saved and the tests passed.", { exact: true }),
  ).toHaveCount(1);
  await expect.poll(() => state.streamCalls).toBeGreaterThan(0);
  await expect(page.getByLabel("Message Zuse")).toBeDisabled();
  await page.reload();
  await expect(
    page.getByText("The fix is saved and the tests passed.", { exact: true }),
  ).toHaveCount(1);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByLabel("Message Zuse")).toBeEnabled();
  await expect(
    page.getByText("Stopped. Saved work remains available."),
  ).toBeVisible();
});
test("clarification survives refresh and accepts an explicit answer", async ({
  page,
}) => {
  const state = await fixture(page, { question: true });
  await page.goto(`/chat/${sid}`);
  await page.reload();
  await expect(
    page.getByText("Should empty input return an empty string?", {
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Yes, use an empty string" }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect
    .poll(() => state.answers)
    .toEqual([{ answer: "Yes, use an empty string" }]);
  await expect(page.getByLabel("Answer the agent")).toHaveCount(0);
});
test("review exports the exact patch and requires fork consent before approval", async ({
  page,
}, info) => {
  const state = await fixture(page);
  await page.goto(`/chat/${sid}`);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByLabel("Code diff")).toContainText("input?.trim()");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export patch" }).click();
  expect((await download).suggestedFilename()).toBe(`zuse-${reviewId}.patch`);
  await page.getByRole("button", { name: "Prepare pull request" }).click();
  await page.getByLabel("Publish through").selectOption("fork");
  await page.getByLabel("Fork repository name").fill("zuse-contribution");
  await page.getByLabel("PR title").fill("Parser fix");
  await page.getByLabel("Description").fill("Handle missing inputs");
  await page.getByRole("button", { name: "Review PR" }).click();
  await expect(page.getByLabel("Publishing approval")).toContainText(
    "tanis/zuse-contribution",
  );
  expect(state.approvals).toHaveLength(0);
  await expect(
    page.getByRole("button", { name: "Approve & create PR" }),
  ).toBeDisabled();
  await page.getByRole("checkbox").check();
  const panelHeading = (await page.locator(".panel-heading").boundingBox())!;
  const exportButton = (await page
    .getByRole("button", { name: "Export patch" })
    .boundingBox())!;
  expect(exportButton.y).toBeGreaterThanOrEqual(
    panelHeading.y + panelHeading.height,
  );
  await page.screenshot({
    path: info.outputPath("review.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Approve & create PR" }).click();
  expect(state.approvals).toEqual([
    { approvalHash: "b".repeat(64), approveFork: true },
  ]);
  await expect(page.getByRole("link", { name: "Open PR" })).toBeVisible();
  await page.getByRole("button", { name: "Close review" }).click();
  await expect(page.getByRole("link", { name: "Open PR" })).toHaveCount(0);
  await page.getByRole("button", { name: "Publish changes" }).click();
  await expect(page.getByLabel("Publish through")).toHaveValue("fork");
  await expect(page.getByLabel("Fork repository name")).toHaveValue("zuse-contribution");
  await expect(page.getByLabel("PR title")).toHaveValue("Parser fix");
  await expect(page.getByLabel("Description")).toHaveValue("Handle missing inputs");
  expect(state.builds).toBe(1);
});
test("session management, usage and mobile review remain usable without horizontal overflow", async ({
  page,
}, info) => {
  await fixture(page);
  await page.goto(`/chat/${sid}`);
  await page.getByRole("button", { name: "Weekly allowance" }).click();
  await expect(page.locator(".usage-button progress")).toHaveJSProperty("value", 2);
  await expect(page.getByRole("dialog").getByLabel("weekly usage")).toHaveJSProperty("value", 2);
  await expect(page.getByRole("dialog")).not.toContainText(/token/i);
  await expect(page.locator(".usage-button")).not.toContainText(/left|token/i);
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page
    .getByRole("navigation", { name: "Sessions" })
    .getByRole("link")
    .hover();
  await page
    .getByRole("button", { name: "Rename Fix the parser edge case" })
    .click();
  await page.getByLabel("Session title").fill("Parser fix");
  await page.getByRole("button", { name: "Save name" }).click();
  await expect(page.getByRole("heading", { name: "Parser fix" })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByLabel("Code diff")).toBeVisible();
  await expect(page.getByLabel("Message Zuse")).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: info.outputPath("mobile.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Close review" }).click();
  await page.getByRole("button", { name: "Toggle sessions" }).click();
  await page.getByRole("button", { name: "Delete Parser fix" }).click();
  await page
    .getByRole("button", { name: "Delete session", exact: true })
    .click();
  await expect(page).toHaveURL("/");
});
test("development login rejects a bad token and keeps the valid token out of URLs", async ({
  page,
}) => {
  await fixture(page, { development: true, empty: true });
  await page.goto("/");
  await page.getByLabel("Development access token").fill("x".repeat(40));
  await page.getByRole("button", { name: "Open local workspace" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Authentication required",
  );
  await page.getByLabel("Development access token").fill("d".repeat(40));
  await page.getByRole("button", { name: "Open local workspace" }).click();
  await expect(
    page.getByRole("heading", { name: "What are we building?" }),
  ).toBeVisible();
  expect(page.url()).not.toContain("dddd");
});
test("chat accepts image selection and pasted screenshots, removes previews and sends only remaining images", async ({ page }) => {
  await fixture(page);
  await page.goto(`/chat/${sid}`);
  const input = page.getByLabel("Message Zuse");
  const bytes = await input.screenshot();
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach images" }).click();
  await (await picker).setFiles({ name: "first.png", mimeType: "image/png", buffer: bytes });
  await expect(page.getByAltText("Attachment 1")).toBeVisible();
  await input.fill("Review this screenshot");
  await input.evaluate((node, base64) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], "paste.png", { type: "image/png" }));
    node.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true }));
  }, bytes.toString("base64"));
  await expect(page.getByAltText("Attachment 2")).toBeVisible();
  await page.getByLabel("Remove image 1").click();
  const request = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/runs"));
  await page.getByLabel("Send message").click();
  expect((await request).postDataJSON()).toMatchObject({
    instruction: "Review this screenshot", images: ["data:image/png;base64," + bytes.toString("base64")],
  });
  await expect(page.getByAltText("Attachment 1")).toHaveCount(0);
});

test("a lost response keeps the request ID until the browser confirms submission", async ({ page }) => {
  await fixture(page);
  const ids: string[] = [];
  await page.route(`**/sessions/${sid}/runs`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    ids.push(route.request().postDataJSON().requestId);
    if (ids.length === 1) return route.abort();
    await route.fulfill({ status: 202, json: { run_id: rid } });
  });
  await page.goto(`/chat/${sid}`);
  const input = page.getByLabel("Message Zuse");
  const send = page.getByRole("button", { name: "Send message" });
  await input.fill("Check the parser");
  await send.click();
  await expect(page.getByRole("alert")).toBeVisible();
  await send.click();
  await expect(input).toHaveValue("");
  await input.fill("Check the parser");
  await send.click();
  await expect(input).toHaveValue("");
  expect(ids[0]).toBeTruthy();
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});
test("quota rejection preserves the user's instruction for a later retry", async ({
  page,
}) => {
  await fixture(page);
  await page.route(`**/sessions/${sid}/runs`, async (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 429,
          json: { error: "Hourly usage limit reached. Resets at 2026-12-17T07:00:00.000Z." },
        })
      : route.fallback(),
  );
  await page.goto(`/chat/${sid}`);
  await page
    .getByLabel("Message Zuse")
    .fill("Please continue with the next change");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Hourly usage limit reached. Resets " + await page.evaluate(() => new Date("2026-12-17T07:00:00.000Z").toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })),
  );
  await expect(page.getByLabel("Message Zuse")).toHaveValue(
    "Please continue with the next change",
  );
});
test("a rejected publishing plan leaves the review available and performs no approval", async ({
  page,
}) => {
  const state = await fixture(page);
  await page.route(`**/reviews/${reviewId}/publish-plan`, (route) =>
    route.fulfill({
      status: 403,
      json: { error: "The GitHub App lacks repository write permission." },
    }),
  );
  await page.goto(`/chat/${sid}`);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.getByRole("button", { name: "Prepare pull request" }).click();
  await page.getByRole("button", { name: "Review PR" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "lacks repository write permission",
  );
  await expect(
    page.getByRole("button", { name: "Export patch" }),
  ).toBeEnabled();
  expect(state.approvals).toHaveLength(0);
});
test("a rejected initial task keeps both the created session and full instruction", async ({
  page,
}) => {
  const state = await fixture(page, { development: true, empty: true });
  state.authenticated = true;
  await page.route(`**/sessions/${sid}/runs`, async (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 429,
          json: { error: "Hourly usage limit reached. Resets at 2026-12-17T07:00:00.000Z." },
        })
      : route.fallback(),
  );
  await page.goto("/");
  await page
    .getByLabel("Task instruction")
    .fill("Keep this entire instruction when the first run is rejected");
  await page.locator('input[type="file"]').setInputFiles({
    name: "screen.png", mimeType: "image/png", buffer: await page.getByLabel("Task instruction").screenshot(),
  });
  await expect(page.getByAltText("Attachment 1")).toBeVisible();
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page).toHaveURL(`/chat/${sid}`);
  await expect(page.getByRole("alert")).toContainText(
    "Hourly usage limit reached. Resets",
  );
  await expect(page.getByLabel("Message Zuse")).toHaveValue(
    "Keep this entire instruction when the first run is rejected",
  );
  await expect(page.getByAltText("Attachment 1")).toBeVisible();
});
test("a blocked session deletion explains the failure inside its dialog", async ({
  page,
}) => {
  await fixture(page);
  await page.route(`**/sessions/${sid}`, async (route) =>
    route.request().method() === "DELETE"
      ? route.fulfill({
          status: 409,
          json: {
            error:
              "Wait for approved publishing to finish before deleting this session.",
          },
        })
      : route.fallback(),
  );
  await page.goto(`/chat/${sid}`);
  await page
    .getByRole("navigation", { name: "Sessions" })
    .getByRole("link")
    .hover();
  await page
    .getByRole("button", { name: "Delete Fix the parser edge case" })
    .click();
  await page
    .getByRole("button", { name: "Delete session", exact: true })
    .click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "Wait for approved publishing to finish",
  );
  await expect(page).toHaveURL(`/chat/${sid}`);
});
test("stopping a pending question preserves it in the saved conversation", async ({
  page,
}) => {
  await fixture(page, { question: true });
  await page.goto(`/chat/${sid}`);
  await expect(page.getByLabel("Answer the agent")).toBeVisible();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByLabel("Answer the agent")).toHaveCount(0);
  await expect(page.getByLabel("Message Zuse")).toBeEnabled();
  await page.reload();
  await expect(
    page.getByText("Should empty input return an empty string?", {
      exact: true,
    }),
  ).toBeVisible();
});


test("project search, pinning, new chat and automatic branch discovery", async ({
  page,
}, info) => {
  await fixture(page);
  await page.goto("/");
  const search = page.getByLabel("Filter tasks");
  await search.fill("absent");
  await expect(page.getByText("No matching tasks.")).toBeVisible();
  await search.fill("parser");
  const menu = page.getByRole("button", {
    name: "Project options for tanis/zuse-code",
  });
  await menu.click();
  await page.getByRole("button", { name: "Pin project" }).click();
  await page.reload();
  await menu.click();
  await expect(
    page.getByRole("button", { name: "Unpin project" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(page.getByLabel("GitHub connection")).toHaveValue("7");
  await expect(
    page.getByRole("combobox", { name: "Branch", exact: true }),
  ).toHaveValue("main");
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(search).toBeHidden();
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("button", { name: "Account & GitHub" }).click();
  await expect(
    page.getByText("tanis/zuse-code", { exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath("account.png") });
  await page.getByRole("button", { name: "Refresh access" }).click();
  await expect(page.getByText(/Private · Default branch/)).toBeVisible();
  await page.setViewportSize({ width: 360, height: 740 });
  await expect(
    page.getByText("tanis/zuse-code", { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("workspace settings preserve text drafts and include draft status in PR approval", async ({
  page,
}, info) => {
  const state = await fixture(page);
  await page.goto("/chat/" + sid);
  const input = page.getByLabel("Message Zuse");
  await input.fill("Work in progress");
  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByRole("switch", { name: /Save text drafts/ }).check();
  await page.getByRole("switch", { name: /Open PRs/ }).check();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();
  await page.screenshot({ path: info.outputPath("settings.png") });
  await page.getByRole("link", { name: "Workspace" }).click();
  await expect(input).toHaveValue("Work in progress");
  await page.reload();
  await expect(input).toHaveValue("Work in progress");
  await page.getByRole("button", { name: "Task options" }).click();
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(page.getByLabel("Session title")).toBeVisible();
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.getByRole("button", { name: "Review actions" }).click();
  await page.screenshot({ path: info.outputPath("workspace.png") });
  await page.getByRole("button", { name: "View full diff" }).click();
  await expect(page.getByLabel("Code diff")).toBeVisible();
  await page.screenshot({ path: info.outputPath("diff.png") });
  await page.getByRole("button", { name: "Prepare pull request" }).click();
  await page.getByRole("button", { name: "Review PR", exact: true }).click();
  await expect(page.getByLabel("Publishing approval")).toContainText(
    "opens a draft pull request",
  );
  expect(state.approvals).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("Review changes")).toHaveCount(0);
  await expect(page.getByText("Changed files · 1")).toBeVisible();
});

test("opt-in text drafts clear after task submission", async ({
  page,
}, info) => {
  await fixture(page, { empty: true });
  await page.goto("/#settings");
  await page.getByRole("switch", { name: /Save text drafts/ }).check();
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByRole("link", { name: "Workspace" }).click();
  const prompt = page.getByLabel("Task instruction");
  await prompt.fill("Fix the parser edge case");
  await page.reload();
  await expect(prompt).toHaveValue("Fix the parser edge case");
  await page
    .getByPlaceholder("owner/repository or GitHub URL")
    .fill("tanis/zuse-code");
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page).toHaveURL("/chat/" + sid);
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await expect(prompt).toHaveValue("");
  await page.getByRole("button", { name: "Weekly allowance" }).click();
  await expect(page.getByRole("dialog")).toContainText("2% used");
  await page.screenshot({ path: info.outputPath("usage.png") });
});


test("chat shows the deployment model and keeps repository metadata out of the title", async ({ page }) => {
  await fixture(page);
  await page.route("**/models", route => route.fulfill({ json: [{ id: "new-model", name: "new-model" }] }));
  await page.goto(`/chat/${sid}`);
  await expect(page.locator(".model-label")).toHaveText("new-model");
  await expect(page.locator(".session-title")).not.toContainText("tanis/zuse-code");
  await expect(page.locator(".session-title")).not.toContainText("zuse/");
});


test("activity rows show targets, outcomes and expandable output", async ({ page }, info) => {
  await fixture(page);
  const events = [
    ["read", "src/app/page.tsx"],
    ["grep", "PrivacyBadge in src/"],
    ["edit", "src/components/PrivacyBadge.tsx"],
  ].flatMap(([name, target], index) => [
    { sequence: String(index * 2 + 1), type: "tool.started", payload: { id: String(index), name, target } },
    { sequence: String(index * 2 + 2), type: "tool.completed", payload: { id: String(index), name, isError: index === 2, text: "Result " + index } },
  ]);
  await page.route("**/runs/*/events?*", route => route.fulfill({ json: events }));
  await page.goto("/chat/" + sid);
  const rows = page.locator(".tool summary");
  await expect(rows.locator(".tool-action")).toHaveText(["Reading", "Searching", "Editing"]);
  await expect(rows.locator(".tool-target")).toHaveText(["src/app/page.tsx", "PrivacyBadge in src/", "src/components/PrivacyBadge.tsx"]);
  await expect(rows.last().locator(".status-dot")).toHaveAttribute("aria-label", "Failed");
  await page.screenshot({ path: info.outputPath("actions.png") });
  await rows.last().click();
  await expect(page.getByText("Result 2")).toBeVisible();
  await page.setViewportSize({ width: 320, height: 740 });
  expect(await rows.evaluateAll(items => items.every(row => row.scrollWidth <= row.clientWidth))).toBe(true);
});

test("100 tool calls keep three recent actions and expandable earlier failures", async ({
  page,
}) => {
  await fixture(page);
  const events = Array.from({ length: 100 }, (_, i) => ({
    sequence: String(i + 1),
    type: "tool.completed",
    payload: {
      id: "t" + i,
      name: i === 3 ? "edit" : "read",
      text: "Result " + i,
      isError: i === 3,
    },
  }));
  await page.route("**/runs/*/events?*", (route) =>
    route.fulfill({ json: events }),
  );
  await page.goto("/chat/" + sid);
  const history = page.locator(".activity-toggle");
  await expect(history).toContainText("97 earlier steps");
  await expect(history).toContainText("1 failed");
  await expect(page.locator(".tool")).toHaveCount(3);
  await history.click();
  await expect(page.locator(".tool")).toHaveCount(100);
  const failure = page.locator(".tool").nth(3);
  await expect(failure.locator("summary")).toContainText("Editing");
  await failure.locator("summary").click();
  await expect(page.getByText("Result 3", { exact: true })).toBeVisible();
  await history.click();
  await expect(page.locator(".tool")).toHaveCount(3);
});

test("live work shows reading, browser and editing actions with one animated status", async ({
  page,
}, info) => {
  await fixture(page, { running: true });
  await page.route("**/runs/*/events?*", (route) => {
    const stream = route.request().headers().accept === "text/event-stream";
    if (stream)
      return route.fulfill({
        contentType: "text/event-stream",
        body: "event: end\n\n",
      });
    return route.fulfill({
      json: [
        {
          sequence: "1",
          type: "tool.completed",
          payload: { id: "one", name: "read", text: "ok" },
        },
        {
          sequence: "2",
          type: "tool.completed",
          payload: { id: "preview", name: "browser_open" },
        },
        {
          sequence: "3",
          type: "tool.started",
          payload: { id: "two", name: "edit" },
        },
      ],
    });
  });
  await page.clock.install();
  await page.goto("/chat/" + sid);
  const line = page.locator(".tool summary");
  await expect(line).toHaveCount(3);
  await expect(line).toContainText(["Reading", "Opening", "Editing"]);
  const status = page.locator(".activity-status");
  const phrase = await status.innerText();
  await page.clock.fastForward(6000);
  await expect(status).toHaveText(phrase);
  await page.clock.fastForward(6500);
  await expect(status).toContainText(
    /Assembling|Tinkering|Putting pieces|Wiring/,
  );
  const icon = status.locator(".activity-icon");
  await expect(icon).toHaveAttribute("data-phase", "building");
  await expect(icon).toHaveCSS("animation-name", "spin");
  await page.screenshot({ path: info.outputPath("activity.png") });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(icon).toHaveCSS("animation-name", "none");
  await page.setViewportSize({ width: 320, height: 740 });
  expect(await line.evaluateAll((rows) => rows.every(el => el.scrollWidth <= el.clientWidth))).toBe(
    true,
  );
});

test("streamed Markdown tables and task lists replace the live status", async ({
  page,
}, info) => {
  await fixture(page, { running: true });
  const parts = [
    "Here are the tools.\n\n| Tool | Route | What it does |\n|---|---|---|\n",
    "| **Merge PDF** | `/merge` | Combine multiple PDF files into a single document. |\n| **Split PDF** | `/split` | Extract pages or split by ranges. |\n\n- [x] Checked routes",
  ];
  await page.route("**/runs/*/events?*", (route) => {
    if (route.request().headers().accept === "text/event-stream")
      return route.fulfill({
        contentType: "text/event-stream",
        body: "event: end\n\n",
      });
    return route.fulfill({
      json: parts.map((text, i) => ({
        sequence: String(i + 1),
        type: "assistant.delta",
        payload: { text },
      })),
    });
  });
  await page.goto("/chat/" + sid);
  await expect(page.getByRole("columnheader")).toHaveCount(3);
  await expect(page.getByRole("cell")).toHaveCount(6);
  await expect(page.getByRole("checkbox")).toBeChecked();
  await expect(page.locator(".activity-line, .working")).toHaveCount(0);
  await expect(page.getByText("Working in your sandbox")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("table.png") });
  await page.setViewportSize({ width: 360, height: 740 });
  expect(
    await page
      .locator(".timeline")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
});

test("sending a follow-up dismisses the previous inline review immediately", async ({
  page,
}) => {
  await fixture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/chat/" + sid);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByLabel("Code diff")).toBeVisible();
  await page.getByLabel("Message Zuse").fill("What does this do?");
  await page.getByLabel("Send message").click();
  await expect(page.getByLabel("Review changes")).toHaveCount(0);
  await expect(page.locator(".change-summary")).toHaveCount(0);
  await expect(page.getByLabel("Message Zuse")).toBeDisabled();
  await expect(page.locator(".change-summary")).toHaveCount(0);
});
