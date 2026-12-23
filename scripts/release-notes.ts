/**
 * The body of a GitHub release page, from the `CHANGELOG.md` entry the portal's Change Log shows.
 *
 *   bun scripts/release-notes.ts v1.5.0
 *
 * Refuses a tag that is not the newest version in the file: the portal in that image would name
 * another version than its release page (release-notes-and-changelog, "A release page is written").
 */
import { currentVersion, parseChangeLog, releaseNotes } from "../shared/changelog.ts";

const entries = parseChangeLog(await Bun.file(new URL("../CHANGELOG.md", import.meta.url)).text());
const tag = Bun.argv[2] ?? "";
if (tag !== `v${currentVersion(entries)}`) {
  console.error(`"${tag}" is not v${currentVersion(entries)}, the newest version in CHANGELOG.md`);
  process.exit(1);
}
await Bun.write(Bun.stdout, releaseNotes(entries[0]!));
