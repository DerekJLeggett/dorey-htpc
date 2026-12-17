/**
 * Just enough WebSocket (RFC 6455) to let a browser join a room.
 *
 * The host is dependency-free on purpose (see the Dockerfile and the README), so
 * this file implements the SERVER half of the handshake and the framing rather
 * than pulling in `ws`. Only text messages are used by the room — a join, an
 * input every 33 ms, and a snapshot every 50 ms — but a browser is free to
 * fragment a message (a 400-point route is ~16 KB) and to send ping/close, so
 * those are handled the way the spec says rather than the way this client
 * happens to behave.
 *
 * The seam is small: `acceptWebSocket` answers the handshake and returns a
 * connection whose only outputs are `onText(text)` and `onClose()`. Nothing in
 * here knows what a room is.
 *
 * Traps this encodes:
 *
 * - A CLIENT frame is always masked; a server that accepts an unmasked one is
 *   not speaking the protocol, so it is refused with 1002.
 * - The payload length lives in one field with two escape values (126 → 16-bit,
 *   127 → 64-bit), and the mask key follows THAT, not the opcode.
 * - A close must be echoed, or the client waits for its own timeout.
 * - `head` bytes from the HTTP upgrade are the first frames: a caller that drops
 *   them loses a join that arrived in the same packet as the handshake.
 */
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** No room message is remotely this big; anything larger is a protocol fault. */
export const MAX_MESSAGE_BYTES = 1 << 20;

export const OP = {
  continuation: 0x0,
  text: 0x1,
  binary: 0x2,
  close: 0x8,
  ping: 0x9,
  pong: 0xa,
};

/** The `Sec-WebSocket-Accept` value for a client's `Sec-WebSocket-Key`. */
/** @param {string} key */
export function acceptKey(key) {
  return createHash('sha1').update(`${key}${GUID}`).digest('base64');
}

/** The 101 response. CRLF, exactly one blank line, and nothing else. */
/** @param {string} key */
export function handshakeResponse(key) {
  return (
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n` +
    '\r\n'
  );
}

/**
 * One server frame — never masked (only clients mask).
 *
 * Lengths below 126 are one byte; 126 and 127 are the escapes, so a 16 KB
 * snapshot takes the 16-bit form and a huge one still works.
 */
/**
 * @param {number} opcode
 * @param {string | Buffer} [payload]
 */
export function encodeFrame(opcode, payload = '') {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const length = body.length;
  let head;
  if (length < 126) {
    head = Buffer.alloc(2);
    head[1] = length;
  } else if (length <= 0xffff) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, body]);
}

/**
 * @param {Buffer} payload
 * @param {Buffer} mask
 */
function unmask(payload, mask) {
  const out = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    out[i] = payload[i] ^ mask[i & 3];
  }
  return out;
}

/** One connection's framing state: buffer, fragments, and a closed flag. */
export class WsConnection {
  /**
   * @param {import('node:stream').Duplex} socket
   * @param {{ onText?: (text: string) => void, onClose?: () => void, maxBytes?: number }} [options]
   */
  constructor(socket, { onText = () => {}, onClose = () => {}, maxBytes = MAX_MESSAGE_BYTES } = {}) {
    this.socket = socket;
    this.onText = onText;
    this.onClose = onClose;
    this.maxBytes = maxBytes;
    /** @type {Buffer<ArrayBufferLike>} */
    this.buffer = Buffer.alloc(0);
    /** @type {Buffer[]} */
    this.fragments = [];
    this.fragmentOpcode = null;
    this.closed = false;
    /** @type {any} */ (socket).setNoDelay?.(true);
    socket.on('data', (chunk) => this.consume(chunk));
    socket.on('close', () => this.finish());
    socket.on('error', () => this.finish());
  }

  /** @param {string} text */
  send(text) {
    if (!this.closed && this.socket.writable) {
      this.socket.write(encodeFrame(OP.text, text));
    }
  }

  /**
   * @param {number} [code]
   * @param {string} [reason]
   */
  close(code = 1000, reason = '') {
    if (this.closed) {
      return;
    }
    const reasonBytes = Buffer.from(reason, 'utf8').subarray(0, 120);
    const body = Buffer.alloc(2 + reasonBytes.length);
    body.writeUInt16BE(code, 0);
    reasonBytes.copy(body, 2);
    if (this.socket.writable) {
      this.socket.write(encodeFrame(OP.close, body));
      this.socket.end();
    }
    this.finish();
  }

  finish() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.onClose();
  }

  /** Bytes from the socket (or the upgrade's `head`). */
  /** @param {Buffer<ArrayBufferLike>} chunk */
  consume(chunk) {
    if (this.closed) {
      return;
    }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (!this.closed && this.parseOne()) {
      /* keep going: one read can hold several frames */
    }
  }

  parseOne() {
    const buffer = this.buffer;
    if (buffer.length < 2) {
      return false;
    }
    const fin = (buffer[0] & 0x80) !== 0;
    const opcode = buffer[0] & 0x0f;
    const masked = (buffer[1] & 0x80) !== 0;
    let length = buffer[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < offset + 2) {
        return false;
      }
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length < offset + 8) {
        return false;
      }
      const big = buffer.readBigUInt64BE(offset);
      if (big > BigInt(this.maxBytes)) {
        this.close(1009, 'message too big');
        return false;
      }
      length = Number(big);
      offset += 8;
    }
    if (length > this.maxBytes) {
      this.close(1009, 'message too big');
      return false;
    }
    // A client frame MUST be masked; the control frames are short by rule.
    if (!masked) {
      this.close(1002, 'client frames must be masked');
      return false;
    }
    if (offset + 4 > buffer.length) {
      return false;
    }
    const mask = buffer.subarray(offset, offset + 4);
    offset += 4;
    if (buffer.length < offset + length) {
      return false;
    }
    const payload = unmask(buffer.subarray(offset, offset + length), mask);
    this.buffer = buffer.subarray(offset + length);
    this.frame(fin, opcode, payload);
    return true;
  }

  /**
   * @param {boolean} fin
   * @param {number} opcode
   * @param {Buffer} payload
   */
  frame(fin, opcode, payload) {
    if (opcode === OP.close) {
      this.close();
      return;
    }
    if (opcode === OP.ping) {
      if (this.socket.writable) {
        this.socket.write(encodeFrame(OP.pong, payload));
      }
      return;
    }
    if (opcode === OP.pong) {
      return;
    }
    if (opcode === OP.text || opcode === OP.binary) {
      if (fin) {
        this.deliver(opcode, payload);
      } else {
        this.fragments = [payload];
        this.fragmentOpcode = opcode;
      }
      return;
    }
    if (opcode === OP.continuation) {
      if (this.fragmentOpcode === null) {
        this.close(1002, 'continuation without a message');
        return;
      }
      this.fragments.push(payload);
      const size = this.fragments.reduce((sum, part) => sum + part.length, 0);
      if (size > this.maxBytes) {
        this.close(1009, 'message too big');
        return;
      }
      if (fin) {
        const whole = Buffer.concat(this.fragments);
        const kind = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = null;
        this.deliver(kind, whole);
      }
    }
  }

  /**
   * @param {number} opcode
   * @param {Buffer} payload
   */
  deliver(opcode, payload) {
    // The room speaks text; a binary frame is accepted and dropped rather than
    // closing a connection over something the protocol allows.
    if (opcode === OP.text) {
      this.onText(payload.toString('utf8'));
    }
  }
}

/**
 * Answer a websocket upgrade and return the connection, or destroy the socket.
 *
 * `onText` may fire before this function returns (the caller passes the
 * upgrade's `head` in afterwards, but a fast client can have its join already in
 * the socket buffer), so handlers must be closures over state that exists.
 */
/**
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:stream').Duplex} socket
 * @param {{ onText?: (text: string) => void, onClose?: () => void, maxBytes?: number }} [handlers]
 */
export function acceptWebSocket(request, socket, handlers = {}) {
  const key = request.headers['sec-websocket-key'];
  const upgrade = String(request.headers.upgrade ?? '').toLowerCase();
  if (upgrade !== 'websocket' || typeof key !== 'string' || !key.trim()) {
    socket.destroy();
    return null;
  }
  socket.write(handshakeResponse(key.trim()));
  return new WsConnection(socket, handlers);
}
