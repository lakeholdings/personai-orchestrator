# Phone notifications (Web Push)

The phone remote (`/remote`) can notify the person's phone, even when the page is closed:

| When | Title | Opens | Who gets it |
|---|---|---|---|
| A computer asks the owner before a risky or admin step (approvals, §8) | "Approve on *PC name*?" with the step and the AI that asked | `/remote#approvals` (Approve / Deny there) | Browsers signed in with the `owner` or `approve` scope |
| A hosted task asks the person (`ask_person`) | "person.ai needs you" | `/replay?task=…` | Every browser of the account |
| A hosted task that ran 20 s or longer ends | "Task done" / "Task didn't finish" / "Task stopped" | `/replay?task=…` | Every browser of the account |

The approvals list also shows on the remote's main screen whenever something is waiting, so a
phone with the remote open decides without a notification.

## How it works

- Standard Web Push: RFC 8030 delivery, RFC 8291 payload encryption (aes128gcm), RFC 8292
  VAPID. Implemented on Node's crypto in `src/push/webpush.ts`; the encryption is checked
  against the RFC 8291 example in `test/push.test.ts`. Push services (Apple, Google, Mozilla,
  Microsoft) only relay ciphertext.
- The server only sends to those push services' hosts (`allowedEndpoint`), never to an
  address a client made up.
- A subscription the push service reports gone (404/410) is deleted; 20 failures in a row also
  delete it. Each account keeps its newest 10 browsers.
- The service worker (`/remote/sw.js`) only shows notifications and opens the page on a tap.
  It caches nothing.

## API (user token)

```
GET    /v1/push/key                               { enabled, public_key }   (no token needed)
POST   /v1/push/subscriptions                     { endpoint, keys: { p256dh, auth }, label? }  -> 201
GET    /v1/push/subscriptions?endpoint=...        { on, subscriptions: [{ id, label, created_at, last_ok_at }] }
DELETE /v1/push/subscriptions                     { endpoint }
POST   /v1/push/test                              { sent, failed }
```

## Settings

| Variable | Meaning |
|---|---|
| `VAPID_PRIVATE_KEY` | P-256 private key, 32 bytes base64url. Unset in production = no notifications. On test servers (`TEST_MODE=1`) a key is derived from the server's secret, so they work with no setup. |
| `VAPID_SUBJECT` | Contact for push services (RFC 8292), default `https://person.ai`. |
| `PUSH_EXTRA_HOSTS` | Tests only: extra push hosts (`host:port`, comma-separated). |

Make a key once and keep it (changing it turns notifications off on every phone until they're
turned on again):

```
node -e "const e=require('crypto').createECDH('prime256v1');e.generateKeys();console.log(e.getPrivateKey().toString('base64url'))"
```

## Phones

- Android (Chrome, Edge, Firefox) and desktop browsers: Settings (⋯) in the remote, "Turn on
  notifications".
- iPhone and iPad (iOS 16.4+): only from the Home Screen app. Open the remote in Safari, Share,
  Add to Home Screen, open it from there, then turn notifications on. The remote says so when it
  runs in a Safari tab.
