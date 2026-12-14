/**
 * What each computer last did, kept in memory for the test console's "why is it offline?" view.
 * Nothing personal: times, outcomes and the app version only. Lost on restart, by design.
 */
export interface DeviceDiag {
  state_at?: string;
  app_version?: string;
  relay_at?: string;
  relay_result?: string;
}

const devices = new Map<string, DeviceDiag>();
const rejected: { at: string; reason: string }[] = [];

export const diag = {
  stateFetched(deviceId: string, appVersion?: string) {
    const d = devices.get(deviceId) ?? {};
    d.state_at = new Date().toISOString();
    if (appVersion) d.app_version = appVersion;
    devices.set(deviceId, d);
  },
  relay(deviceId: string, result: string) {
    const d = devices.get(deviceId) ?? {};
    d.relay_at = new Date().toISOString();
    d.relay_result = result;
    devices.set(deviceId, d);
  },
  relayRejected(reason: string) {
    rejected.unshift({ at: new Date().toISOString(), reason });
    rejected.length = Math.min(rejected.length, 20);
  },
  snapshot() {
    return { devices: Object.fromEntries(devices), relay_rejected: [...rejected] };
  },
};
