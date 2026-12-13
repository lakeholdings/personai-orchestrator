# Desktop app updates

Installed apps update themselves from `app` in `GET /v1/device/state` (personai-rc
`docs/personai/api-contracts.md` §25). The orchestrator decides what goes there.

## How a new version reaches installed apps

1. `scripts/release-desktop.ps1 -Version x.y.z -Push` in personai-rc starts the signed build.
2. The build uploads the installer and writes `release.json` (version, https url, sha256, size).
3. One more step in that workflow announces it:
   `node announce-release.mjs release.json --api https://staging-api.person.ai`
   with the Actions secret `PAI_RELEASES_SECRET` (= the orchestrator's `INTERNAL_SECRET_RELEASES`).
   That secret can only announce and change releases, nothing else.
4. The orchestrator stores it and tells every connected PC to re-read its state, spread over a
   minute. Each PC in the rollout gets the installer, checks size, sha256 and the Person.ai LLC
   signature, and installs at a quiet moment.

## Rules the server enforces

- The installer URL must be https, under `APP_INSTALLER_URL_PREFIX` (the signed-build bucket), and
  contain the version. A published version's file can't be swapped; ship a new version instead.
- Re-announcing the same build is harmless and keeps any pause, smaller rollout or minimum.
- Rollout: `rollout_percent` picks a stable share of computers (a hash of the device id).
- Pause: `paused=true` stops offering the installer at once. Rollouts also pause themselves when
  `ROLLOUT_PAUSE_AFTER_FAILURES` (default 3) different PCs report `rolled_back` or `failed`.
- `min_supported_version`: PCs below it stop taking AI connections until they update.
- `required=true`: a security fix; PCs install as soon as no AI task is running.

## Day to day

```
export PAI_RELEASES_SECRET=...            # from the secret store
node scripts/announce-release.mjs --list  # versions, rollout, update reports
node scripts/announce-release.mjs --set 0.1.2 paused=true
node scripts/announce-release.mjs --set 0.1.2 paused=false rollout_percent=100
node scripts/announce-release.mjs --set 0.1.2 min_supported_version=0.1.1 required=true
```
