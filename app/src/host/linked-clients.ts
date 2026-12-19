import { z } from 'zod';
import type { ComputeAction, DirectoryReply } from '../../../protocol/thread/v2';

const name = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const id = z.string().regex(/^cg-[\w-]{22}$/);
const request = z.strictObject({
  kind: z.literal('linkRequest'),
  request: z.string().regex(/^mc-[\w-]{22}$/),
  name: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  callback: z.string().regex(/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$/),
  expiresAt: z.int().positive(),
});
const grant = z.object({
  id,
  name,
  personal: z.boolean().nullish(),
  signInUntil: z.int().positive().nullish(),
  state: z.enum(['active', 'revoked', 'expired']),
  projectName: z.string().min(1),
  active: z.int().nonnegative(),
  policy: z.object({
    expiresAt: z.int().positive(),
    computers: z.array(z.string()),
    permissions: z.array(z.string()),
    automatic: z.boolean(),
  }),
});
const receipt = z.object({ kind: z.literal('grant'), grant });
const page = z.strictObject({
  kind: z.literal('grants'),
  grants: z.array(grant).max(32),
  before: z.int().positive().nullable(),
});

export type LinkRequest = z.output<typeof request>;
export type LinkedClient = z.output<typeof grant>;
type Action = Extract<ComputeAction, { kind: 'grants' | 'lookup' | 'link' | 'revoke' }>;

// This port is paired-only. Do not pass browser cookies, tokens or sign-in
// URLs to the paired device, or expose owner methods to MCP sessions.
export class LinkedClients {
  constructor(private readonly send: (action: Action) => Promise<DirectoryReply>) {}

  private async receive(action: Action) {
    const reply = await this.send(action);
    if (reply.kind !== 'compute') throw Error('Linked clients are unavailable.');
    return reply.result;
  }

  async list(before?: number) {
    const data = page.parse(await this.receive({ kind: 'grants', before }));
    if (
      (before && data.before && data.before >= before) ||
      new Set(data.grants.map((row) => row.id)).size !== data.grants.length
    )
      throw Error('Invalid client list.');
    return { clients: data.grants.filter((item) => item.state === 'active'), before: data.before };
  }

  async lookup(code: string) {
    return request.parse(await this.receive({ kind: 'lookup', code: code.trim() }));
  }

  async link(preview: LinkRequest, label: string) {
    const expected = request.parse(preview);
    const display = name.parse(label.trim());
    const result = receipt.parse(
      await this.receive({ kind: 'link', request: expected.request, name: display }),
    );
    if (result.grant.name !== display || !result.grant.personal || result.grant.state !== 'active')
      throw Error('Link unconfirmed.');
    return result.grant;
  }

  async unlink(client: LinkedClient) {
    const result = receipt.parse(await this.receive({ kind: 'revoke', id: id.parse(client.id) }));
    if (result.grant.id !== client.id || result.grant.state !== 'revoked') throw Error('Unlink unconfirmed.');
  }
}
