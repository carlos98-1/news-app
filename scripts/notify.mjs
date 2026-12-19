// Alerts for big new stories. Each story alerts at most once, on every channel available:
//   - macOS notification when running on your Mac (not in CI)
//   - the ntfy app (iPhone/Mac) when NTFY_TOPIC is set
import { execFile } from "node:child_process";

const PER_RUN = 5;
const onMac = process.platform === "darwin" && !process.env.CI;

// HTTP headers must be Latin-1; ntfy accepts RFC 2047 encoded words for anything else.
const header = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`);

async function ntfy(topic, title, item) {
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: "POST",
    body: item.title,
    headers: { Title: header(title), Click: item.link, Tags: "newspaper" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
}

// Text goes in as script arguments, never spliced into the AppleScript source.
function macNotify(title, item) {
  return new Promise((resolve, reject) =>
    execFile("osascript", [
      "-e", "on run argv",
      "-e", 'display notification (item 2 of argv) with title "My News" subtitle (item 1 of argv)',
      "-e", "end run",
      title, item.title,
    ], { timeout: 10_000 }, (e) => (e ? reject(e) : resolve())),
  );
}

export async function notifyBig(items, sent, { firstRun, catNames, now }) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic && !onMac) return;
  const fresh = items.filter((i) => i.big && !(i.id in sent));
  for (const i of fresh) sent[i.id] = now;
  if (firstRun) return; // first run: everything is "new", don't flood

  for (const i of fresh.slice(0, PER_RUN)) {
    const title = `${catNames[i.cat]} · ${i.source}`;
    if (topic) await ntfy(topic, title, i).catch((e) => console.error(`ntfy: ${e.message}`));
    if (onMac) await macNotify(title, i).catch((e) => console.error(`mac notify: ${e.message}`));
  }
  if (fresh.length) console.log(`alerts: ${Math.min(fresh.length, PER_RUN)} sent`);
}

// One-off check that alerts reach you: `npm run notify:test`, or the workflow's
// "Only send a test notification" option when running the Update news workflow on GitHub.
export async function sendTest() {
  const topic = process.env.NTFY_TOPIC;
  if (!topic && !onMac) throw new Error("NTFY_TOPIC is not set, so there's nowhere to send the test");
  const item = { title: "Test notification: alerts are working.", link: "https://github.com/carlos98-1/news-app" };
  if (topic) await ntfy(topic, "My News · Test", item);
  if (onMac) await macNotify("Test", item);
}
