// Observed on Rex revision 64. See README for the wire references.
const end = Buffer.from('\x1b\\');
const maxSnapshot = 64 * 1024 * 1024;

export type Part =
  | { kind: 'snapshot' | 'output'; bytes: Buffer }
  | { kind: 'resize'; cols: number; rows: number; owner: string | null }
  | { kind: 'exit'; code: number };

export function hello(ticket: string) {
  const bytes = Buffer.from(ticket, 'base64url');
  if (bytes.length !== 16) throw new Error('Invalid Rex data ticket');
  return Buffer.concat([Buffer.of(1), bytes]);
}

export class Stream {
  private prefix?: Buffer;
  private pending: Buffer = Buffer.alloc(0);
  private initial: Buffer[] = [];
  private length = 0;
  private restored = false;

  // Frames can split any byte of a snapshot, control sequence or UTF-8 character.
  *read(frame: Buffer): Generator<Part> {
    if (!this.prefix) {
      if (frame[0] === 0x82) throw new Error('Rex rejected stream (' + frame[1] + ')');
      if (frame.length < 32 || frame[0] !== 0x81) throw new Error('Unknown Rex data handshake');
      this.prefix = Buffer.from('\x1b_rex1;' + frame.readBigUInt64LE(24) + ';');
      return;
    }
    let data = this.pending.length ? Buffer.concat([this.pending, frame]) : frame;
    this.pending = Buffer.alloc(0);
    while (data.length) {
      const start = data.indexOf(this.prefix);
      let count = start;
      if (start < 0) {
        // Hold only a suffix that could be the start of a Rex APC.
        count = data.length;
        for (let n = Math.min(count, this.prefix.length - 1); n > 0; n--) {
          if (data.subarray(-n).equals(this.prefix.subarray(0, n))) {
            count -= n;
            break;
          }
        }
      }
      if (count) {
        const bytes = data.subarray(0, count);
        if (this.restored) yield { kind: 'output', bytes };
        else {
          this.length += count;
          if (this.length > maxSnapshot) throw new Error('Rex snapshot exceeds 64 MiB');
          this.initial.push(bytes);
        }
        data = data.subarray(count);
      }
      if (start < 0) break;
      const stop = data.indexOf(end, this.prefix.length);
      if (stop < 0) {
        if (data.length > 1024 * 1024) throw new Error('Oversized Rex control message');
        break;
      }
      if (!this.restored) {
        // The first nonce-tagged APC delimits the binary Ghostty snapshot.
        const bytes = Buffer.concat(this.initial);
        this.initial = [];
        if (bytes.toString('ascii', 0, 8) !== 'GHOSTSNP' || bytes.readUInt16LE(8) !== 1)
          throw new Error('Unsupported Ghostty snapshot');
        yield { kind: 'snapshot', bytes };
        this.restored = true;
      }
      const message = JSON.parse(data.toString('utf8', this.prefix.length, stop));
      data = data.subarray(stop + end.length);
      if (message.type === 'resize') {
        const { cols, rows, owner } = message;
        yield { kind: 'resize', cols, rows, owner };
      }
      if (message.type === 'child_exited') yield { kind: 'exit', code: message.exit_code };
    }
    this.pending = data;
  }
}
