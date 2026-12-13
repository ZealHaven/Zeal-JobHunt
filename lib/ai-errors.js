// Shared AI error types (Plan 4). Kept dependency-free so both the model
// catalog and the opencode runner can throw them without a cycle.

/** Provider/network failure. 502 by default; runner maps 429/401 explicitly. */
export class AiProviderError extends Error {
  constructor(message = 'AI provider error', status = 502) {
    super(message);
    this.name = 'AiProviderError';
    this.status = status;
  }
}

/** The account has no usable AI provider/profile (nothing to call). */
export class AiConfigError extends Error {
  constructor(message = 'No AI provider configured — add one in Settings') {
    super(message);
    this.name = 'AiConfigError';
    this.status = 409;
  }
}

/** Invalid provider input (URL, key, bundle, label, model). */
export class AiInputError extends Error {
  constructor(message = 'Invalid AI provider configuration') {
    super(message);
    this.name = 'AiInputError';
    this.status = 400;
  }
}
