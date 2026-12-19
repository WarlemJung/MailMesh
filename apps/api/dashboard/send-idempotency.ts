/** In-memory guard against duplicate test sends after uncertain network outcomes. */
export type TestEmail = {
  from: string;
  to: readonly string[];
  subject: string;
  text: string;
};

export function createTestSendTracker() {
  let last: { fingerprint: string; idempotencyKey: string } | undefined;

  return {
    async idempotencyKey(projectId: string, projectToken: string, message: TestEmail) {
      // Keep a digest, never the plaintext API key, in long-lived in-memory state.
      const encoded = new TextEncoder().encode(JSON.stringify([projectId, projectToken, message]));
      const buffer = await crypto.subtle.digest('SHA-256', encoded);
      const fingerprint = Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
      if (!last || last.fingerprint !== fingerprint) {
        last = { fingerprint, idempotencyKey: crypto.randomUUID() };
      }
      return last.idempotencyKey;
    },
    confirmed() { last = undefined; },
    clear() { last = undefined; },
  };
}
