import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { recordAll, replayDir } from './fakes/record-replay.ts';

// The replay fixtures the platform's connector matrix serves are recorded from the same
// fakes these tests use. A fake or a connector query that changes without re-recording
// fails here: node packages/connectors/test/fakes/record-replay.ts

describe('replay fixtures', () => {
  it('match a fresh recording of the fake APIs', async () => {
    for (const [kind, text] of Object.entries(await recordAll())) {
      expect(await readFile(new URL(`${kind}.json`, replayDir), 'utf8'), kind).toBe(text);
    }
  });
});
