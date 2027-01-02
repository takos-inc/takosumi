/**
 * Keeps the work of a request alive until it has an answer, also after the
 * client has left.
 *
 * Requests of one isolate share start-up work: the service composition, schema
 * checks, one refresh of a credential. The Workers runtime drops the work of a
 * request whose client left. Work that such a request had begun for others then
 * never settles, and every later request that waits for it fails until the
 * isolate is replaced.
 */
export function keepRequestWork<T>(
  context: { waitUntil(promise: Promise<unknown>): void } | undefined,
  answer: Promise<T>,
): Promise<T> {
  context?.waitUntil(answer.then(() => {}, () => {}));
  return answer;
}
