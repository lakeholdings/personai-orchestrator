person.ai local test server
===========================

Runs the person.ai orchestrator on this PC so you can test the whole path
(an AI -> MCP -> person.ai -> the app on this PC) before the staging server exists.
Nothing to install: Node.js and the database are inside this folder.
Only this PC can reach it.

1. Double-click start-test-server.cmd. A window opens and the test console opens
   in your browser (http://127.0.0.1:8787/test). Keep the window open.
2. Double-click start-app-on-test-server.cmd and press Enter (this PC). person.ai restarts (minimized to
   the tray), talking to the test server.
3. In person.ai, click Connect. Type the code it shows into the test console and
   click Approve.
4. In the test console, click "Create key" next to your PC. It shows the key, a
   ready-made command for Claude Code, and a config for other MCP apps.
5. Try it: in the test console, "List tools", pick one and "Call". Or add the key
   to Claude Code and ask it to use your computer.

If person.ai crashes or hangs, Windows restarts it on the normal server, not the
test server. Run start-app-on-test-server.cmd again to put it back.

To go back: close the server window and run start-app-normally.cmd.
Test data stays in the "data" folder; delete it to start fresh.

If Windows SmartScreen asks about node.exe: it is the official Node.js 22 build
from nodejs.org (signed by OpenJS Foundation).
