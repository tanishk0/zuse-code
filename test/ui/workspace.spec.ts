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
      payload: { id: "tool1", name: "bash" },
    },
    {
      sequence: "3",
      type: "tool.completed",
      payload: {
        id: "tool1",
        name: "bash",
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
    reviews: [] as { id: string }[],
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
          tokens: {
            hourly: 1000,
            weekly: 12000,
            hourlyLimit: 50000,
            weeklyLimit: 500000,
            hourlyRemaining: 49000,
            weeklyRemaining: 488000,
          },
          resets: {
            hourly: new Date(Date.now() + 3600000).toISOString(),
            weekly: new Date(Date.now() + 86400000).toISOString(),
          },
          storedBytes: 24000,
          accounting: "Includes outstanding reservations.",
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
      else if (path === "/github/branches")
        data = {
          branches: [{ name: "main" }, { name: "develop" }],
          nextPage: null,
        };
      else if (path === "/sessions" && method === "POST") {
        state.creates.push(body());
        state.sessions = [session];
        data = session;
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
        state.reviews = [{ id: reviewId }];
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
            branch: `zuse/${sid}`,
            baseBranch: "main",
            expectedHead: null,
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
        state.publications[0].pr_url =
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
  await page.getByRole("button", { name: "Generate review" }).click();
  await expect(page.getByLabel("Code diff")).toContainText("input?.trim()");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export patch" }).click();
  expect((await download).suggestedFilename()).toBe(`zuse-${reviewId}.patch`);
  await page.getByRole("button", { name: "Prepare pull request" }).click();
  await page.getByLabel("Publish through").selectOption("fork");
  await page.getByLabel("Fork repository name").fill("zuse-contribution");
  await page.getByRole("button", { name: "Review publishing plan" }).click();
  await expect(page.getByLabel("Publishing approval")).toContainText(
    "tanis/zuse-contribution",
  );
  expect(state.approvals).toHaveLength(0);
  await expect(
    page.getByRole("button", { name: "Approve & create PR" }),
  ).toBeDisabled();
  await page.getByRole("checkbox").check();
  await page.screenshot({
    path: info.outputPath("review.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Approve & create PR" }).click();
  expect(state.approvals).toEqual([
    { approvalHash: "b".repeat(64), approveFork: true },
  ]);
  await expect(page.getByRole("link", { name: "Open PR" })).toBeVisible();
});
test("session management, usage and mobile review remain usable without horizontal overflow", async ({
  page,
}, info) => {
  await fixture(page);
  await page.goto(`/chat/${sid}`);
  await page.getByRole("button", { name: "Weekly allowance" }).click();
  await expect(page.getByRole("dialog")).toContainText(
    "488,000 tokens remaining",
  );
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
  await page.getByRole("button", { name: "Generate review" }).click();
  await expect(page.getByLabel("Code diff")).toBeVisible();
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
test("quota rejection preserves the user's instruction for a later retry", async ({
  page,
}) => {
  await fixture(page);
  await page.route(`**/sessions/${sid}/runs`, async (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 429,
          json: { error: "Hourly token allowance exhausted." },
        })
      : route.fallback(),
  );
  await page.goto(`/chat/${sid}`);
  await page
    .getByLabel("Message Zuse")
    .fill("Please continue with the next change");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Hourly token allowance exhausted",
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
  await page.getByRole("button", { name: "Generate review" }).click();
  await page.getByRole("button", { name: "Prepare pull request" }).click();
  await page.getByRole("button", { name: "Review publishing plan" }).click();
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
          json: { error: "Hourly token allowance exhausted." },
        })
      : route.fallback(),
  );
  await page.goto("/");
  await page
    .getByLabel("Task instruction")
    .fill("Keep this entire instruction when the first run is rejected");
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page).toHaveURL(`/chat/${sid}`);
  await expect(page.getByRole("alert")).toContainText(
    "Your instruction is kept below for retry",
  );
  await expect(page.getByLabel("Message Zuse")).toHaveValue(
    "Keep this entire instruction when the first run is rejected",
  );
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
