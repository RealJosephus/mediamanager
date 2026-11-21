/** Observe the actual default HTTP reader while leaving byte-mode readers available. */
export function observeResponseReader<Chunk>(body: ReadableStream<Chunk>,
  observe: (reader: ReadableStreamDefaultReader<Chunk>) => void): void {
  const acquire = body.getReader.bind(body);
  function getReader(options: { mode: 'byob' }): ReadableStreamBYOBReader;
  function getReader(): ReadableStreamDefaultReader<Chunk>;
  function getReader(options?: ReadableStreamGetReaderOptions): ReadableStreamReader<Chunk>;
  function getReader(options?: ReadableStreamGetReaderOptions): ReadableStreamReader<Chunk> {
    if (options?.mode === 'byob') return acquire({ mode: 'byob' });
    const reader = acquire();
    observe(reader);
    return reader;
  }
  body.getReader = getReader;
}
