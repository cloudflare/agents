/**
 * `source`, read through a reader held here: when `signal` aborts the
 * source is cancelled and the stream handed out ends, whether or not the
 * source noticed the abort itself. A part is read from the source only
 * when the stream handed out is read. `seen` is shown each part as it is
 * handed on: it adds no stream and no reading ahead.
 */
export function cancelledAt<T>(
  source: ReadableStream<T>,
  signal: AbortSignal,
  seen?: (part: T) => void
): ReadableStream<T> {
  const reader = source.getReader();
  let stop: () => void = () => {};
  return new ReadableStream<T>(
    {
      start(controller) {
        stop = () => {
          void reader.cancel(signal.reason).catch(() => {});
          try {
            controller.close();
          } catch {
            // Already closed or errored.
          }
        };
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      },
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            signal.removeEventListener("abort", stop);
            controller.close();
          } else {
            seen?.(next.value);
            controller.enqueue(next.value);
          }
        } catch (error) {
          signal.removeEventListener("abort", stop);
          // After the stop the stream has ended already.
          if (!signal.aborted) controller.error(error);
        }
      },
      cancel(reason) {
        signal.removeEventListener("abort", stop);
        return reader.cancel(reason);
      }
    },
    // Nothing is read from the source ahead of whoever reads this stream.
    { highWaterMark: 0 }
  );
}
