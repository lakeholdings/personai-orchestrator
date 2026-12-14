person.ai: point the app at a test server
=========================================

For the PC you want the AI to control. The test server runs somewhere else
(the temporary cloud server, or another computer).

1. Double-click start-app-on-test-server.cmd.
2. Paste the test server's address, for example https://personai-test.onrender.com,
   and press Enter. It is remembered for next time.
3. person.ai restarts minimized in the tray. Open it and click Connect.
4. Open <address>/test in a browser (any computer), sign in with the test console
   password, type the code the app shows, and click Approve.
5. Click "Create key" in the test console to connect an AI, or try tools right there.

If person.ai crashes or hangs, Windows restarts it on the normal server.
Run start-app-on-test-server.cmd again to put it back.

To go back for good: run start-app-normally.cmd and connect again.
