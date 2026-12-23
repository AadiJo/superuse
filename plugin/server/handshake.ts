// What the server tells a client when it connects: the tools and the instructions.
//
// The launcher (run.sh) sends these before any Node process exists, so it reads them from
// handshake.txt, as JSON on two lines. After editing this file, write that one again:
//
//   node plugin/server/handshake.ts            writes handshake.txt
//   node plugin/server/handshake.ts --check    exits 1 if handshake.txt is stale (CI runs this)

import fs from "node:fs";

const API = `Control Windows apps with JavaScript. The code runs in an async function with a persistent \`desktop\` object; top-level let/const persist between calls. Return a value or call log(...) to see output.

desktop.windows(filter?)            -> approved windows as {id, pid, app, title, minimized?}; other apps as {app, approved: false}
desktop.window("TestPad" | {pid,id,title,app}) -> Window  (binding an app that isn't approved asks the user)
desktop.open("Calculator" | "C:\\\\path\\\\app.exe") -> Window  (launch in the background)

w.state({query?, diff?, max?, screenshot?}) -> string  accessibility tree; rows tagged [N] are actionable; query "a|b" matches either; diff lists rows added (+), changed (~) and removed (-) since the last state()
w.find("Save", role?)                        -> N | null  best match by element name (exact first); role like "Button"
w.click(N | [x, y], {double?, right?})       element N from state() or find(), or pixels in the latest screenshot; a list item is selected, {double: true} opens it
w.setValue(N, "text")                        set a text box value directly (fastest way to enter text)
w.select(N, "Pro")                           choose an option in combo box N (verified)
w.type("text", N?)                           type at the focus, or into element N
w.key("enter" | "ctrl+s" | "alt+f4")         keys go to this window
w.drag([x1, y1], [x2, y2])                   pixels in the latest screenshot
w.menu("File > Save As...")                  invoke a menu item by its labels (background; some apps need {foreground: true})
w.waitFor("text", ms?)                       wait until text shows up in the tree; returns matching rows
w.screenshot()                               attach an image of the window

Web pages in Chrome, Edge, Helium and other Chromium browsers, over the browser's DevTools (background, keys included). Inside a tab use a Page: w.click/type/key don't reach a page in the background.
w.page(tabText?) -> Page               the selected tab, or the tab whose title or URL contains tabText
                                       (under "browsers": "tab", only the selected tab and tabs you opened)
p.newTab(url) -> Page                  open your own background tab; leaves the user's tabs alone
p.read({query?, screenshot?}) -> string  page outline, then actionable refs like [p3:12]
p.find("Next", role?) -> ref | null    best match by name, like w.find; role like "button"
p.click(ref | [x, y])   p.type(ref, "text", {replace?})   p.key("Enter" | "ctrl+a")   p.select(ref, "Pro")
p.go(url)   p.tabs()   p.waitFor("text", ms?)   p.screenshot() (selected tab only)   p.close()  (tabs you opened)
A ref stays valid across reads and calls while its element is on the page. Open URLs with p.go() or p.newTab(), not the address bar. Work in a tab you opened, unless the user asked about a page they have open.

Input goes to the target window in the background: the user's mouse and focus are not touched. Minimized windows work too (screenshots and pixel clicks don't); leave them minimized.
If an action is refused in the background, click/type/key/drag/menu accept {foreground: true}, which briefly takes focus and the real cursor; the user may be asked first. Use it only when setValue/select can't do the job.
Don't sleep: state(), find() and waitFor() already wait for the UI to settle after actions.
An element keeps its number across reads of its window, in later calls too. A number whose element has left the window is refused; read state() again and use the numbers it shows.
If an action opens a dialog, the result notes the new window; bind it with desktop.window({pid: w.pid, title: "..."}).
Terminals, password managers and security prompts are off limits. Never type secrets you see on screen into other apps.

Work in few calls: batch several actions and the verifying read into one call. A call is cut off after 90 s: split longer waits and loops. Example:
  const w = await desktop.window("TestPad");
  const ed = await w.find("Text editor");
  await w.setValue(ed, "alpha\\r\\nbeta"); await w.key("ctrl+s");
  return (await w.state({query: "Text editor"})).split("\\n")[0];  // header shows the title; a leading * means unsaved`;

export const TOOLS = [
  { name: "js", description: API, inputSchema: { type: "object", properties: { code: { type: "string", description: "JavaScript to run" } }, required: ["code"] } },
  { name: "js_reset", description: "Reset the JavaScript context (clears variables).", inputSchema: { type: "object", properties: {} } },
];

/** The fields of the `initialize` result that are the same for every client. */
export const SERVER = {
  capabilities: { tools: {} },
  instructions: "Windows desktop computer use through one `js` tool: native apps, and web pages in the user's open Chrome, Edge or Helium (w.page(), which attaches to the running browser without a prompt). Batch actions and checks into few calls; input runs in the background without taking the user's mouse.",
};

if (import.meta.main) {
  const file = new URL("./handshake.txt", import.meta.url);
  // The launcher puts its own fields in front of SERVER's, so that line has no opening brace.
  const text = `${JSON.stringify(SERVER).slice(1)}\n${JSON.stringify({ tools: TOOLS })}\n`;
  if (!process.argv.includes("--check")) fs.writeFileSync(file, text);
  else if (fs.readFileSync(file, "utf8") !== text) {
    console.error("plugin/server/handshake.txt is stale: run node plugin/server/handshake.ts");
    process.exitCode = 1;
  }
}
