import type { Duplex } from "node:stream";
import { once } from "node:events";

export type Chunk = string | Uint8Array;

/** Buffered, promise-based line/byte reader and backpressure-aware writer around a socket. */
export class Conn {
	private chunks: Buffer[] = [];
	private buf: Buffer = Buffer.alloc(0);
	private total = 0;
	private wake: (() => void) | null = null;
	closed = false;
	private authTimer: NodeJS.Timeout | undefined;
	private failedLogins = 0;

	/**
	 * `idleMs` applies once the session is established. With `preAuthMs` the connection starts in a pre-auth phase:
	 * hard deadline of `preAuthMs` plus a short idle timeout, until `authenticated()` is called.
	 */
	constructor(
		readonly socket: Duplex,
		readonly ip: string,
		private idleMs: number,
		preAuthMs?: number,
	) {
		socket.on("data", (c: Buffer) => {
			this.chunks.push(c);
			this.total += c.length;
			this.notify();
		});
		const end = () => {
			clearTimeout(this.authTimer);
			this.closed = true;
			this.notify();
		};
		socket.on("end", end);
		socket.on("close", end);
		socket.on("error", end);
		if (preAuthMs !== undefined) {
			this.setIdle(Math.min(15_000, preAuthMs));
			this.authTimer = setTimeout(() => this.preAuthExpired(), preAuthMs);
		} else this.setIdle(idleMs);
	}

	private setIdle(ms: number): void {
		const s = this.socket;
		if ("setTimeout" in s && typeof s.setTimeout === "function") s.setTimeout(ms, () => (this.authTimer ? this.preAuthExpired() : s.destroy()));
	}

	private preAuthExpired(): void {
		console.warn(`[net] ${this.ip} pre-auth timeout`);
		this.destroy();
	}

	/** Leaves the pre-auth phase: drops the hard deadline and switches to the normal idle timeout. */
	authenticated(): void {
		clearTimeout(this.authTimer);
		this.authTimer = undefined;
		this.setIdle(this.idleMs);
	}

	get isAuthenticated(): boolean {
		return this.authTimer === undefined;
	}

	/** Counts a failed login; drops the connection after 3. Returns true when the connection was dropped. */
	loginFailed(): boolean {
		if (++this.failedLogins < 3) return false;
		console.warn(`[net] ${this.ip} too many failed logins on one connection`);
		this.destroy();
		return true;
	}

	private notify(): void {
		const w = this.wake;
		this.wake = null;
		w?.();
	}

	private async more(): Promise<boolean> {
		if (this.closed) return false;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.wake = resolve;
		await promise;
		return true;
	}

	private flatten(): void {
		if (this.chunks.length === 0) return;
		this.buf = Buffer.concat([this.buf, ...this.chunks]);
		this.chunks = [];
	}

	/** Next line without its CRLF/LF terminator; null on EOF. */
	async readLine(max = 1 << 20): Promise<Buffer | null> {
		for (;;) {
			this.flatten();
			const nl = this.buf.indexOf(0x0a);
			if (nl !== -1) {
				const end = nl > 0 && this.buf[nl - 1] === 0x0d ? nl - 1 : nl;
				const line = this.buf.subarray(0, end);
				this.buf = this.buf.subarray(nl + 1);
				this.total -= nl + 1;
				return line;
			}
			if (this.buf.length > max) {
				this.destroy();
				return null;
			}
			if (!(await this.more())) return null;
		}
	}

	async readBytes(n: number): Promise<Buffer | null> {
		while (this.total < n) if (!(await this.more())) return null;
		this.flatten();
		const out = this.buf.subarray(0, n);
		this.buf = this.buf.subarray(n);
		this.total -= n;
		return out;
	}

	/** Reads an SMTP DATA body up to the lone "." line; undot-stuffs; null if over `max` bytes or EOF. */
	async readDotTerminated(max: number): Promise<{ data: Buffer; tooBig: boolean } | null> {
		const parts: Buffer[] = [];
		let size = 0;
		let tooBig = false;
		for (;;) {
			const line = await this.readLine();
			if (line === null) return null;
			if (line.length === 1 && line[0] === 0x2e) break;
			const l = line.length > 1 && line[0] === 0x2e && line[1] === 0x2e ? line.subarray(1) : line;
			size += l.length + 2;
			if (size > max) {
				tooBig = true;
				if (size > 2 * max) {
					this.destroy();
					return null;
				}
				continue;
			}
			parts.push(l, Buffer.from("\r\n"));
		}
		return { data: tooBig ? Buffer.alloc(0) : Buffer.concat(parts), tooBig };
	}

	async write(...data: Chunk[]): Promise<void> {
		if (this.closed || this.socket.destroyed) return;
		for (const d of data) {
			const b = typeof d === "string" ? Buffer.from(d, "latin1") : d;
			if (!this.socket.write(b)) await once(this.socket, "drain").catch(() => {});
		}
	}

	destroy(): void {
		this.closed = true;
		this.socket.destroy();
	}

	end(): void {
		this.closed = true;
		this.socket.end();
	}
}
