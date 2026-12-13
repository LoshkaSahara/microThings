'use strict';

const MAX_JSON = 32 * 1024 * 1024;
const MAX_BINARY = 128 * 1024 * 1024;
const MAX_OUTSTANDING = 64;

function checkLengths(json, binary) {
  if (!json || json > MAX_JSON || binary > MAX_BINARY) throw new Error('Недопустимый размер сообщения');
}

// Read each byte only once, including large one-shot screenshot payloads.
function decoder(receive) {
  const header = Buffer.alloc(8);
  let part = header;
  let offset = 0;
  let message;
  return chunk => {
    while (chunk.length) {
      const copied = chunk.copy(part, offset);
      offset += copied;
      chunk = chunk.subarray(copied);
      if (offset !== part.length) continue;
      offset = 0;
      if (part === header) {
        const jsonLength = header.readUInt32LE();
        checkLengths(jsonLength, header.readUInt32LE(4));
        part = Buffer.allocUnsafe(jsonLength);
      } else if (message === undefined) {
        message = JSON.parse(part.toString('utf8'));
        const length = header.readUInt32LE(4);
        if (length) {
          // A dedicated backing store is safe to hand directly to Electron.
          // It cannot contain JSON, another reply or bytes from Node's pool.
          part = Buffer.allocUnsafeSlow(length);
        } else {
          receive(message, Buffer.alloc(0));
          message = undefined;
          part = header;
        }
      } else {
        receive(message, part);
        message = undefined;
        part = header;
      }
    }
  };
}

function transport(child, host, onEvent, onFailure) {
  const pending = new Map();
  let nextId = 0;
  let closed = false;

  function fail() {
    if (closed) return;
    closed = true;
    for (const { reject } of pending.values()) reject(new Error('Нативный процесс недоступен'));
    pending.clear();
    onFailure();
  }

  function send(message, raw) {
    if (closed || !child.stdin.writable) throw new Error('Нативный процесс недоступен');
    const json = Buffer.from(JSON.stringify(message));
    const size = raw?.length ?? 0;
    checkLengths(json.length, size);
    if (child.stdin.writableLength + json.length + size > MAX_JSON + MAX_BINARY) {
      throw new Error('Переполнена очередь нативных операций');
    }
    const header = Buffer.allocUnsafe(8);
    header.writeUInt32LE(json.length);
    header.writeUInt32LE(size, 4);
    child.stdin.write(header);
    child.stdin.write(json);
    if (size) child.stdin.write(raw);
  }

  function request(envelope, raw) {
    return new Promise((resolve, reject) => {
      if (pending.size >= MAX_OUTSTANDING && envelope.system !== 'shutdown') {
        throw new Error('Слишком много одновременных запросов');
      }
      const id = ++nextId;
      send({ id, ...envelope }, raw);
      pending.set(id, { resolve, reject });
    });
  }

  // Never wait on Rust while servicing a callback from it. Window startup
  // and modal dialogs may need further requests before a response arrives.
  const read = decoder(({ id, value, error, call, op, args, label, event, payload }, raw) => {
    if (call != null) {
      Promise.resolve().then(() => host(op, args, raw)).then(
        result => send({ reply: call, value: result ?? null }),
        reason => send({ reply: call, error: String(reason) })
      ).catch(fail);
    } else if (event) {
      onEvent(label, event, payload);
    } else {
      const promise = pending.get(id);
      if (!promise) throw new Error('Неизвестный ответ');
      pending.delete(id);
      if (error != null) promise.reject(new Error(String(error)));
      else promise.resolve(raw.length ? raw.buffer : value);
    }
  });
  child.stdout.on('data', chunk => {
    try { read(chunk); } catch { fail(); }
  });
  child.on('exit', fail);
  child.on('error', fail);
  child.stdout.on('error', fail);
  child.stdin.on('error', fail);
  return {
    system: (system, args = {}) => request({ system, args }),
    invoke: (label, command, args, raw) => request({ label, command, args }, raw),
  };
}

module.exports = { decoder, transport };
