import * as Sse from "effect/encoding/Sse";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/**
 * Parses a complete SSE text payload into events using `Sse.makeParser`, dropping `retry:`
 * directives that `Sse.decode` turns into stream failures.
 */
export const parseSseText = (
  text: string,
  options?: Sse.DecodeOptions,
): Effect.Effect<ReadonlyArray<Sse.Event>, Sse.SseError> =>
  Effect.suspend(() => {
    const events: Array<Sse.Event> = [];
    const parser = Sse.makeParser((event) => {
      if (event._tag === "Event") {
        events.push(event);
      }
    }, options);
    const firstError = parser.feed(text);
    if (firstError !== undefined) return Effect.fail(firstError);
    // Flush a final event when an HTTP response omits the trailing blank line.
    const flushError = parser.feed("\n\n");
    if (flushError !== undefined) return Effect.fail(flushError);
    return Effect.succeed(events);
  });

/**
 * Decodes a text stream of Server-Sent Events using `Sse.makeParser`, dropping `retry:` priming
 * events instead of failing the stream.
 */
export const decodeSseStream = <E, R>(
  stream: Stream.Stream<string, E, R>,
  options?: Sse.DecodeOptions,
): Stream.Stream<Sse.Event, E | Sse.SseError, R> =>
  Stream.suspend(() => {
    let events: Array<Sse.Event> = [];
    const parser = Sse.makeParser((event) => {
      if (event._tag === "Event") {
        events.push(event);
      }
    }, options);
    return stream.pipe(
      Stream.mapEffect(
        Effect.fnUntraced(function* (chunk) {
          const error = parser.feed(chunk);
          const out = events;
          events = [];
          if (error !== undefined) return yield* error;
          return out;
        }),
      ),
      Stream.flattenIterable,
    );
  });
