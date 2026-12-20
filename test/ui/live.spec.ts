// Drives the real API, queue, Pi worker, Docker tools, persistence, questions and review through a browser without paid model calls.
import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
const token = "ui-fixture-token-".repeat(3);
test.afterAll(async ({ request }) => {
  await request.post("http://127.0.0.1:3317/__test/cleanup", {
    headers: { authorization: `Bearer ${token}` },
  });
  await expect
    .poll(
      async () => {
        try {
          return (
            await request.get("http://127.0.0.1:3317/healthz", {
              timeout: 1000,
            })
          ).status();
        } catch {
          return 0;
        }
      },
      { timeout: 30000 },
    )
    .toBe(0);
});
test("real saved workspace survives reload, answers a question, exports the patch and cancels a follow-up", async ({
  page,
  browser,
}, info) => {
  await page.goto("/");
  await page.getByLabel("Development access token").fill(token);
  await page.getByRole("button", { name: "Open local workspace" }).click();
  await page
    .getByLabel("Task instruction")
    .fill("Create a proof file and run its test");
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  await expect(
    page.getByText("Keep the proof file?", { exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByText("Keep the proof file?", { exact: true }),
  ).toBeVisible();
  // Use a separate login and storage context, as on a second device.
  const phone = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  await phone.goto(page.url());
  await phone.getByLabel("Development access token").fill(token);
  await phone.getByRole("button", { name: "Open local workspace" }).tap();
  await expect(
    phone.getByText("Keep the proof file?", { exact: true }),
  ).toBeVisible();
  await phone.getByRole("button", { name: "Keep it", exact: true }).tap();
  await phone.getByRole("button", { name: "Continue", exact: true }).tap();
  await expect(
    page.getByText("The proof file is saved. The recorded test passed.", {
      exact: true,
    }),
  ).toHaveCount(1);
  await expect(page.getByLabel("Message Zuse")).toBeEnabled();
  await expect(
    phone.getByText("The proof file is saved. The recorded test passed.", {
      exact: true,
    }),
  ).toBeVisible();
  await phone.getByRole("button", { name: "Review", exact: true }).tap();
  await expect(phone.getByLabel("Code diff")).toContainText("browser proof");
  await phone.getByRole("button", { name: "Close review" }).tap();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByLabel("Changed files")).toContainText("proof.txt");
  await expect(page.getByLabel("Code diff")).toContainText("browser proof");
  await page.getByText("Recorded commands & results").click();
  await expect(
    page.getByText("node --test proof.test.mjs", { exact: true }),
  ).toBeVisible();
  const nextDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export patch" }).click();
  const download = await nextDownload,
    file = await download.path();
  expect(await readFile(file, "utf8")).toContain("+browser proof");
  await page.screenshot({
    path: info.outputPath("real-workspace.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Close review" }).click();
  await page.getByLabel("Message Zuse").fill("Wait for my next instruction");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator('.activity-line[data-live="true"]')).toBeVisible();
  await expect(phone.locator('.activity-line[data-live="true"]')).toBeVisible();
  await expect(
    phone.getByText("Wait for my next instruction", { exact: true }),
  ).toBeVisible();
  await phone.screenshot({ path: info.outputPath("phone-live.png") });
  await phone.getByRole("button", { name: "Stop", exact: true }).tap();
  await expect(
    page.getByText("Stopped. Saved work remains available."),
  ).toBeVisible();
  await phone.close();
  await page.reload();
  await expect(
    page.getByText("The proof file is saved. The recorded test passed.", {
      exact: true,
    }),
  ).toHaveCount(1);
  await expect(page.getByLabel("Message Zuse")).toBeEnabled();
  await page.getByRole("button", { name: "Task options" }).click();
  await page.getByRole("button", { name: "History", exact: true }).click();
  const initial = page.getByRole("option", {
    name: /initial workspace import/,
  });
  await page.getByRole("combobox", { name: "Checkpoint" }).selectOption({
    value: (await initial.getAttribute("value"))!,
  });
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(
    page.getByText(/Restored files and agent context/),
  ).toBeVisible();
});
