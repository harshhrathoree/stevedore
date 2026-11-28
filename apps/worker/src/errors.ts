/**
 * Throw this from a handler when retrying cannot help (invalid input, a record that
 * does not exist...). The job skips its remaining attempts and goes straight to the
 * dead-letter queue, instead of wasting retries and delaying the alert.
 */
export class NonRetryableError extends Error {
  override readonly name = 'NonRetryableError';
}
