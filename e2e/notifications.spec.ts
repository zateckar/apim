import { expect, test } from "@playwright/test";
import { expectNoErrors, openPortal, screenTitle, watchErrors } from "./_helpers";

/**
 * The bell and the mailbox.
 *
 * Read state is the signed-in person's, kept on the control plane (`mail_read_state`). Marking
 * something read is a write, and this suite runs against a stack that is usually shared, so these
 * specs only read: they check that what the screens show is what the server holds for this reader.
 * That "marking everything read survives a reload" is proved against a control plane the test owns,
 * in `test/notifications.test.ts`, which is where a write belongs.
 */

test("the bell opens with focus inside it, and its count is the server's", async ({ page }) => {
  const errors = watchErrors(page);
  const application = await openPortal(page);

  const server = await (
    await page.request.get(`/api/notifications?applicationId=${application}&limit=25`)
  ).json();

  const bell = page.getByRole("button", { name: /^Notifications/ });
  await expect(bell).toBeVisible();
  await expect(bell).toHaveAccessibleName(
    server.unread > 0 ? `Notifications, ${server.unread} unread` : "Notifications",
  );

  await bell.click();

  const popover = page.getByRole("dialog", { name: "Notifications" });
  await expect(popover).toBeVisible();
  // Focus moves into the dialog as it opens, and the button names the dialog it controls.
  await expect(popover).toBeFocused();
  await expect(bell).toHaveAttribute("aria-expanded", "true");
  const controls = await bell.getAttribute("aria-controls");
  expect(controls).toBeTruthy();
  await expect(popover).toHaveAttribute("id", controls!);

  if (server.items.length === 0) {
    // Nothing has happened to this application yet, which the popover says rather than showing an
    // empty box.
    await expect(popover.getByText("Nothing yet")).toBeVisible();
  } else {
    await expect(popover.locator(".notif-item")).toHaveCount(server.items.length);
    const unread = server.items.filter((item: { read: boolean }) => !item.read).length;
    await expect(popover.locator(".notif-item.is-unread")).toHaveCount(unread);
    // Unread is said to a screen reader too, not only shown by the tint.
    await expect(popover.locator(".notif-item .sr-only")).toHaveCount(unread);
  }

  // Escape closes it, and hands focus back to the button that opened it.
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(bell).toBeFocused();
  await expect(bell).not.toHaveAttribute("aria-controls", /.+/);

  expectNoErrors(errors);
});

test("the mailbox lists every message, and says delivery is simulated", async ({ page }) => {
  const errors = watchErrors(page);
  const application = await openPortal(page, "/");
  await page.goto(`/${application}/mail`);
  // Asked for here, with the screen's own limit. Listening for the screen's request instead could
  // catch the bell's on the page before, whose body is gone once the browser has moved on.
  const feed = await (
    await page.request.get(`/api/notifications?applicationId=${application}&limit=200`)
  ).json();

  await expect(screenTitle(page)).toHaveText("Mail");
  test.skip(feed.items.length === 0, "no mail for this application yet");

  await expect(page.locator(".notif-item")).toHaveCount(feed.items.length);

  // The transport is simulated in this phase, and the screen says so rather than implying that
  // somebody's inbox has this message in it.
  await expect(page.getByText(/simulated/i).first()).toBeVisible();

  expectNoErrors(errors);
});
