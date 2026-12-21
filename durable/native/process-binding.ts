// Private service binding between the Thread placement and its Computer
// controller. There is no public HTTP route and no provider secret in a DO.
import type { ProcessResult } from "../../protocol/thread/v2.ts";
import type { Receipt } from "./types.ts";
import { inaccessible } from "../../compute/processes/contract.ts";
import type { ProcessPort, Envelope, Preview } from "./processes.ts";

export function processPort(service: Fetcher): ProcessPort {
  async function send<T>(message: Envelope): Promise<T> {
    const response = await service.fetch("https://processes.internal/", {
      method: "POST",
      body: JSON.stringify(message),
    });
    if (!response.ok) throw Error(response.status === 409 ? await response.text() : inaccessible);
    return response.json<T>();
  }
  return {
    person: (action) => send<ProcessResult>({ role: "person", action }),
    agent: (threadId, request) => send<Receipt | Preview>({ role: "agent", threadId, request }),
  };
}

export async function serve(port: ProcessPort, envelope: Envelope) {
  try {
    const result =
      envelope.role === "person"
        ? await port.person(envelope.action)
        : envelope.role === "agent"
          ? await port.agent(envelope.threadId, envelope.request)
          : null;
    if (result) return { status: 200, body: JSON.stringify(result) };
  } catch (error) {
    // Expose only known control errors. Transport, provider and database
    // exceptions may contain private machine paths or command arguments.
    if (
      error instanceof Error &&
      /^(Input control changed\.|Input delivery unknown\.|Extension exceeds |No extension available|Process already stopped|Process plan expired\.|Process input unavailable|Resize requires |Conflicting Process control key|Conflicting launch key|Specify a command |Use a short Process name)/.test(
        error.message,
      )
    )
      return { status: 409, body: error.message };
  }
  return { status: 403, body: inaccessible };
}
