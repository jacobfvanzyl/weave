// Only these fixed descriptions may cross the public Thread boundary.
export const failures = {
  context: "Input exceeds the context window. Send a shorter message or start a new Thread.",
  idle: "No response data for four minutes. The request timed out. Check Activity before continuing.",
  network: "Connection to the model was lost. Delivery is uncertain. The request was not replayed.",
  access: "The provider refused access. Check sign-in and model availability.",
  busy: "The model provider is busy or rate limited. Try again later.",
  rejected: "The provider rejected the request. Check model settings and context size.",
  incomplete: "The model stream ended unexpectedly. Check Activity before continuing.",
};

function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    function stop() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", stop, { once: true });
  });
}

// Only retry explicit temporary refusals before a successful stream. Never
// repeat an ambiguous POST, a partial stream, a tool or a completed turn.
export function interactive(reserve: () => Promise<unknown>, idleMs = 240_000) {
  let failure: string | undefined;
  async function request(input: RequestInfo | URL, init: RequestInit) {
    const abort = new AbortController();
    const signal = init.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal;
    let timer: ReturnType<typeof setTimeout>;
    function progress() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        failure = failures.idle;
        abort.abort();
      }, idleMs);
    }
    const clear = () => clearTimeout(timer);
    signal.addEventListener("abort", clear, { once: true });
    try {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        progress();
        const response = await fetch(input, { ...init, signal });
        clear();
        // Preserve the provider's overflow classification for Pi compaction.
        const inputError = response.status === 400 || response.status === 413;
        if (inputError) failure = failures.rejected;
        if ((response.ok || inputError) && response.body) {
          const reader = response.body.getReader();
          progress();
          return new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                try {
                  const { done, value } = await reader.read();
                  if (done) {
                    clear();
                    controller.close();
                  } else {
                    progress();
                    controller.enqueue(value);
                  }
                } catch (error) {
                  clear();
                  failure ??= failures.network;
                  controller.error(error);
                }
              },
              cancel(reason) {
                clear();
                return reader.cancel(reason);
              },
            }),
            { status: response.status, headers: response.headers },
          );
        }
        const busy = [429, 503].includes(response.status);
        const retry = response.headers.get("retry-after");
        const delay =
          retry === null ? 0 : /^\d+$/.test(retry) ? +retry * 1000 : Date.parse(retry) - Date.now();
        if (busy && attempt < 3 && delay <= 60_000) {
          await response.body?.cancel();
          await wait(Math.max(delay, 500 * 2 ** attempt), signal);
          signal.throwIfAborted();
          if (!(await reserve())) throw Error("Turn ended");
          continue;
        }
        failure = busy
          ? failures.busy
          : [401, 403].includes(response.status)
            ? failures.access
            : response.status >= 500
              ? failures.network
              : failures.rejected;
        await response.body?.cancel();
        throw Error(failure);
      }
    } catch (error) {
      clear();
      failure ??= failures.network;
      throw error;
    }
  }
  return { request, error: () => failure ?? failures.incomplete };
}
