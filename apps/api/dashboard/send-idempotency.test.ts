import { describe, expect, it } from 'vitest';
import { createTestSendTracker } from './send-idempotency.js';

const message = {
  from: 'verified@example.org',
  to: ['recipient@example.org'],
  subject: 'Validation',
  text: 'MailMesh smoke',
};
describe('dashboard test-send idempotency', () => {
  it('uses the same key when retrying the identical request after uncertainty', async () => {
    const tracker = createTestSendTracker();
    const first = await tracker.idempotencyKey('project-a', 'temporary-secret', message);
    const replay = await tracker.idempotencyKey('project-a', 'temporary-secret', message);
    expect(replay).toBe(first);
  });
  it('creates another key if project, credentials or message change', async () => {
    const tracker = createTestSendTracker();
    const first = await tracker.idempotencyKey('project-a', 'temporary-secret', message);
    expect(await tracker.idempotencyKey('project-b', 'temporary-secret', message)).not.toBe(first);
    expect(await tracker.idempotencyKey('project-a', 'temporary-secret-other', message)).not.toBe(first);
    expect(await tracker.idempotencyKey('project-a', 'temporary-secret', {...message, text:'different'})).not.toBe(first);
  });
  it('starts a new operation after upstream acceptance or session lock', async () => {
    const tracker = createTestSendTracker();
    const first = await tracker.idempotencyKey('project-a', 'temporary-secret', message);
    tracker.confirmed();
    const second = await tracker.idempotencyKey('project-a', 'temporary-secret', message);
    expect(second).not.toBe(first);
    tracker.clear();
    expect(await tracker.idempotencyKey('project-a', 'temporary-secret', message)).not.toBe(second);
  });
});
