// Provisional index limits. Reference-repository measurements will replace these values.

/** Byte estimates apply to the complete UTF-8 output, including JSON punctuation. */
export const limits = Object.freeze({ bytesPerToken: 4, minimumBudget: 256, briefTokens: 2000,
  fileTokens: 1500, lookupTokens: 500, entries: 5, hubs: 5, largest: 5, routes: 5, channels: 5,
  scripts: 8, models: 8, hookTimeoutMs: 30000, hookOutputBytes: 1024 * 1024, hookErrorBytes: 4096, readAttempts: 3,
  // A background refresh ends after this time. A worker runs at most this many refreshes when edits arrive during a refresh.
  refreshTimeoutMs: 10 * 60 * 1000, refreshRounds: 3 });

/** An estimate, not a count from a model tokenizer. */
export const estimatedTokens = (text) => Math.ceil(Buffer.byteLength(text, 'utf8') / limits.bytesPerToken);
