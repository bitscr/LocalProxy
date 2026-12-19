'use strict';

const tls = require('node:tls');
const { Duplex } = require('node:stream');

const { parseVlessLink } = require('./link');
const { parseUuid } = require('./uuid');
const { COMMAND, encodeRequestHeader, responseHeaderSize } = require('./vless-header');
const { upgrade } = require('./websocket');
const { CloudflareEdgePool } = require('./cf-edges');

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_KEEPALIVE_MS = 30000;
const DEFAULT_MAX_ATTEMPTS = 3;

class VlessTunnelError extends Error {
  constructor(message, { address, cause } = {}) {
    super(message);
    this.name = 'VlessTunnelError';
    this.address = address;
    if (cause) this.cause = cause;
  }
}

class TunnelStream extends Duplex {
  constructor(connection, { requestHeader, handshakeTimeoutMs, onClose } = {}) {
    super({ allowHalfOpen: true });
    this.connection = connection;
    this.requestHeader = requestHeader;
    this.requestSent = false;
    this.responseHeaderRead = false;
    this.responseBuffer = Buffer.alloc(0);
    this.onClose = onClose;
    this.settled = false;
    this.bytesRead = 0;
    this.bytesWritten = 0;

    this.handshakeTimer = handshakeTimeoutMs > 0
      ? setTimeout(() => {
        if (!this.responseHeaderRead) {
          this.destroy(new VlessTunnelError('等待 VLESS 响应头超时'));
        }
      }, handshakeTimeoutMs)
      : null;
    this.handshakeTimer?.unref?.();

    connection.on('data', (chunk) => this.consumeResponse(chunk));
    connection.on('end', () => {
      if (!this.responseHeaderRead) {
        this.destroy(new VlessTunnelError('VLESS 隧道在响应头返回前被关闭'));
        return;
      }
      this.push(null);
    });
    connection.on('error', (error) => {
      this.destroy(new VlessTunnelError(`VLESS 隧道出错：${error.message}`, { cause: error }));
    });
    connection.on('close', () => this.finalize());
  }

  consumeResponse(chunk) {
    if (this.responseHeaderRead) {
      this.bytesRead += chunk.length;
      if (!this.push(chunk)) this.connection.pause();
      return;
    }

    this.responseBuffer = this.responseBuffer.length === 0
      ? chunk
      : Buffer.concat([this.responseBuffer, chunk]);
    if (this.responseBuffer.length < 2) return;

    const size = responseHeaderSize(this.responseBuffer);
    if (this.responseBuffer.length < size) return;

    const version = this.responseBuffer[0];
    if (version !== 0x00) {
      this.destroy(new VlessTunnelError(`VLESS 响应版本不受支持：${version}`));
      return;
    }

    this.responseHeaderRead = true;
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }

    const payload = this.responseBuffer.subarray(size);
    this.responseBuffer = Buffer.alloc(0);
    if (payload.length > 0) {
      this.bytesRead += payload.length;
      if (!this.push(payload)) this.connection.pause();
    }
  }

  finalize() {
    if (this.settled) return;
    this.settled = true;
    if (typeof this.onClose === 'function') {
      this.onClose({ bytesRead: this.bytesRead, bytesWritten: this.bytesWritten });
    }
  }

  _read() {
    this.connection.resume();
  }

  setNoDelay(noDelay = true) {
    this.connection.socket.setNoDelay(noDelay);
    return this;
  }

  setTimeout(timeout, callback) {
    if (callback) this.once('timeout', callback);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (timeout > 0) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        this.emit('timeout');
      }, timeout);
      this.idleTimer.unref?.();
    }
    return this;
  }

  setKeepAlive(enable, initialDelay) {
    this.connection.socket.setKeepAlive(enable, initialDelay);
    return this;
  }

  ref() {
    this.connection.socket.ref();
    return this;
  }

  unref() {
    this.connection.socket.unref();
    return this;
  }

  address() {
    return this.connection.socket.address();
  }

  get remoteAddress() {
    return this.connection.socket.remoteAddress;
  }

  get remotePort() {
    return this.connection.socket.remotePort;
  }

  get localAddress() {
    return this.connection.socket.localAddress;
  }

  get localPort() {
    return this.connection.socket.localPort;
  }

  get connecting() {
    return false;
  }

  _write(chunk, encoding, callback) {
    this.bytesWritten += chunk.length;
    let payload = chunk;
    if (!this.requestSent) {
      this.requestSent = true;
      payload = Buffer.concat([this.requestHeader, chunk]);
    }
    this.connection.send(payload).then(() => callback(), (error) => callback(error));
  }

  _final(callback) {
    this.connection.closeFrame(1000).then(() => callback(), () => callback());
  }

  _destroy(error, callback) {
    this.finalize();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.connection.destroy();
    callback(error);
  }
}

function connectTls({ address, port, servername, timeoutMs, rejectUnauthorized, alpn }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = tls.connect({
      host: address,
      port,
      servername,
      rejectUnauthorized,
      ALPNProtocols: alpn && alpn.length > 0 ? alpn : ['http/1.1']
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new VlessTunnelError(`连接 ${address}:${port} TLS 握手超时`, { address }));
    }, timeoutMs);

    socket.once('secureConnect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new VlessTunnelError(`连接 ${address}:${port} 失败：${error.message}`, { address, cause: error }));
    });
  });
}

function readResponseHeader(connection, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    let settled = false;

    const cleanup = () => {
      connection.removeListener('data', onData);
      connection.removeListener('error', onError);
      connection.removeListener('end', onEnd);
      clearTimeout(timer);
    };

    const done = (error, rest) => {
      if (settled) return;
      settled = true;
      cleanup();
      connection.pause();
      if (error) reject(error);
      else resolve(rest);
    };

    const timer = setTimeout(() => {
      done(new VlessTunnelError('等待 VLESS 响应头超时'));
    }, timeoutMs);

    function onError(error) {
      done(new VlessTunnelError(`VLESS 隧道出错：${error.message}`, { cause: error }));
    }

    function onEnd() {
      done(new VlessTunnelError('VLESS 隧道在响应头返回前被关闭'));
    }

    function onData(chunk) {
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      if (buffered.length < 2) return;
      const size = responseHeaderSize(buffered);
      if (buffered.length < size) return;
      const version = buffered[0];
      if (version !== 0x00) {
        done(new VlessTunnelError(`VLESS 响应版本不受支持：${version}`));
        return;
      }
      done(null, buffered.subarray(size));
    }

    connection.on('data', onData);
    connection.on('error', onError);
    connection.on('end', onEnd);
  });
}

class VlessDialer {
  constructor({
    link,
    edgePool,
    handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    keepAliveMs = DEFAULT_KEEPALIVE_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    rejectUnauthorized,
    logger = () => undefined
  }) {
    this.link = typeof link === 'string' ? parseVlessLink(link) : link;
    this.uuidBytes = parseUuid(this.link.uuid);
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.keepAliveMs = keepAliveMs;
    this.maxAttempts = maxAttempts;
    this.rejectUnauthorized = rejectUnauthorized === undefined
      ? !this.link.allowInsecure
      : rejectUnauthorized;
    this.logger = logger;
    this.edgePool = edgePool || new CloudflareEdgePool({
      host: this.link.host,
      port: this.link.port,
      servername: this.link.sni,
      timeoutMs: this.connectTimeoutMs
    });
    this.stats = { attempts: 0, failures: 0, successes: 0, lastAddress: null, lastLatency: null };
  }

  buildHeader({ host, port }) {
    return encodeRequestHeader({
      uuid: this.uuidBytes,
      host,
      port,
      command: COMMAND.TCP
    });
  }

  async dialOnce({ address, host, port }) {
    const startedAt = Date.now();
    const paths = this.link.path === '/' ? ['/', '/ws'] : [this.link.path];
    let connection;
    let lastUpgradeError = null;

    for (let index = 0; index < paths.length; index += 1) {
      const path = paths[index];
      const socket = await connectTls({
        address,
        port: this.link.port,
        servername: this.link.sni,
        timeoutMs: this.connectTimeoutMs,
        rejectUnauthorized: this.rejectUnauthorized,
        alpn: this.link.alpn
      });

      try {
        connection = await upgrade(socket, {
          host: this.link.wsHost,
          path,
          headers: {
            host: this.link.wsHost,
            userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
          },
          timeoutMs: this.handshakeTimeoutMs
        });
        if (path !== this.link.path) {
          this.logger(`vless WebSocket 路径 ${this.link.path} 失败，使用兼容路径 ${path} 成功`);
        }
        break;
      } catch (error) {
        lastUpgradeError = error;
        socket.destroy();
        if (index < paths.length - 1) {
          this.logger(`vless WebSocket 路径 ${path} 失败，重新建立 TLS 后尝试兼容路径 ${paths[index + 1]}：${error.message}`);
        }
      }
    }

    if (!connection) {
      throw new VlessTunnelError(`WebSocket 握手失败：${lastUpgradeError ? lastUpgradeError.message : '未知错误'}`, { address, cause: lastUpgradeError });
    }

    const latency = Date.now() - startedAt;
    this.edgePool.reportSuccess(address, latency);
    this.stats.lastAddress = address;
    this.stats.lastLatency = latency;

    const stream = new TunnelStream(connection, {
      requestHeader: this.buildHeader({ host, port }),
      handshakeTimeoutMs: this.handshakeTimeoutMs
    });

    if (this.keepAliveMs > 0) {
      const timer = setInterval(() => {
        if (stream.destroyed || connection.isClosed) {
          clearInterval(timer);
          return;
        }
        connection.ping().catch(() => clearInterval(timer));
      }, this.keepAliveMs);
      timer.unref?.();
      stream.once('close', () => clearInterval(timer));
    }

    return { stream, address, latency };
  }

  async dial({ host, port }) {
    const target = { host: String(host), port: Number(port) };
    if (!target.host || !Number.isInteger(target.port)) {
      throw new VlessTunnelError('目标地址或端口无效');
    }

    const edges = await this.edgePool.ordered();
    if (edges.length === 0) {
      throw new VlessTunnelError('没有可用的 Cloudflare 边缘地址');
    }

    const attempts = Math.min(this.maxAttempts, edges.length);
    let lastError = null;

    for (let index = 0; index < attempts; index += 1) {
      const address = edges[index];
      this.stats.attempts += 1;
      try {
        const result = await this.dialOnce({ address, ...target });
        this.stats.successes += 1;
        this.logger(`vless 隧道建立成功 ${address} -> ${target.host}:${target.port} (${result.latency}ms)`);
        return result;
      } catch (error) {
        this.stats.failures += 1;
        lastError = error;
        this.edgePool.reportFailure(address);
        this.logger(`vless 边缘 ${address} 失败：${error.message}`);
      }
    }

    throw new VlessTunnelError(
      `所有 Cloudflare 边缘均连接失败：${lastError ? lastError.message : '未知错误'}`,
      { cause: lastError }
    );
  }
}

function createVlessDialer(options) {
  return new VlessDialer(options);
}

async function openVlessTunnel({ link, host, port, ...options }) {
  const dialer = createVlessDialer({ link, ...options });
  const { stream, address, latency } = await dialer.dial({ host, port });
  return { stream, dialer, address, latency };
}

module.exports = {
  VlessDialer,
  VlessTunnelError,
  TunnelStream,
  createVlessDialer,
  openVlessTunnel,
  connectTls,
  readResponseHeader,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_KEEPALIVE_MS
};
