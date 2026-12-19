'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const { ProxyDatabase } = require('./database');
const {
  PortManager,
  parseProxyUri,
  sanitizeProxy,
  normalizeNodeName,
  validateUpstreamAllowlist
} = require('./port-manager');
const { parseVlessLink, isVlessLink } = require('./vless/link');
const { badRequest, notFound, serviceUnavailable } = require('./http-error');

function validate(run) {
  try {
    return run();
  } catch (error) {
    if (error.statusCode) throw error;
    throw badRequest(error.message);
  }
}

function parseProxyInput(input, fallbackName = '') {
  const value = typeof input === 'string' ? input.trim() : '';
  const match = value.match(/(?:^|\s)((?:https?|socks|socks5|socks5h|vless):\/\/\S+)/i);
  if (!match) {
    throw new Error('请输入包含 http、https、socks、socks5、socks5h 或 vless 协议的代理地址');
  }

  const uri = match[1].replace(/^socks:\/\//i, 'socks5://');
  parseProxyUri(uri);
  const suppliedName = value.replace(match[0], ' ').trim() || String(fallbackName || '').trim();
  const generatedName = isVlessLink(uri)
    ? (parseVlessLink(uri).name || `节点-${Math.random().toString(36).slice(2, 7).toUpperCase()}`)
    : `节点-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
  return { name: normalizeNodeName(suppliedName || generatedName), uri };
}

function parseProxyId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function createProxyManager({
  dataDir,
  host = '127.0.0.1',
  portStart = 12001,
  portEnd = 12100
}) {
  const databasePath = path.join(dataDir, 'proxy-manager.db');
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });

  const database = new ProxyDatabase(databasePath);
  database.verifyEncryptionKey();

  const portManager = new PortManager({
    database,
    host,
    portStart,
    portEnd,
    getSetting: (key) => database.getSetting(key)
  });

  const router = express.Router();

  router.get('/info', (req, res) => {
    res.json({
      proxyHost: host,
      portStart,
      portEnd
    });
  });

  router.get('/proxies', (req, res) => {
    res.json(database.listProxies().map(sanitizeProxy));
  });

  router.get('/settings/upstream-allowlist', (req, res) => {
    res.json({ allowlist: database.getSetting('proxy_upstream_allowlist') || '' });
  });

  router.put('/settings/upstream-allowlist', (req, res, next) => {
    try {
      const normalized = validate(() => validateUpstreamAllowlist(req.body && req.body.allowlist));
      database.setSetting('proxy_upstream_allowlist', normalized || null);
      return res.json({ allowlist: database.getSetting('proxy_upstream_allowlist') || '' });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/proxies', async (req, res, next) => {
    try {
      const legacyUri = typeof req.body?.uri === 'string' ? req.body.uri.trim() : '';
      const input = typeof req.body?.input === 'string' ? req.body.input : legacyUri;
      const fallbackName = typeof req.body?.name === 'string' ? req.body.name : '';
      const autoStart = Boolean(req.body?.autoStart);
      const { name, uri } = validate(() => parseProxyInput(input, fallbackName));

      let proxy = await portManager.reservePort({ name, uri });
      if (!proxy) throw serviceUnavailable('没有可分配的本地端口');

      let startError = null;
      if (autoStart) {
        try {
          proxy = await portManager.start(proxy);
        } catch (error) {
          startError = error.message;
        }
      }

      const payload = sanitizeProxy(proxy);
      if (startError) payload.startError = startError;
      return res.status(201).json(payload);
    } catch (error) {
      return next(error);
    }
  });

  router.post('/proxies/batch', async (req, res, next) => {
    try {
      const text = typeof req.body?.text === 'string' ? req.body.text : '';
      const autoStart = Boolean(req.body?.autoStart);
      const lines = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));

      if (!lines.length) {
        throw badRequest('请输入至少一条代理链接');
      }
      if (lines.length > 100) {
        throw badRequest('单次批量导入最多支持 100 条节点');
      }

      const created = [];
      const errors = [];

      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        try {
          const { name, uri } = parseProxyInput(line);
          let proxy = await portManager.reservePort({ name, uri });
          if (!proxy) {
            errors.push({ line: index + 1, input: line, error: '没有可分配的本地端口' });
            break;
          }
          let startError = null;
          if (autoStart) {
            try {
              proxy = await portManager.start(proxy);
            } catch (error) {
              startError = error.message;
            }
          }
          const item = sanitizeProxy(proxy);
          if (startError) item.startError = startError;
          created.push(item);
        } catch (error) {
          errors.push({ line: index + 1, input: line, error: error.message });
        }
      }

      return res.status(created.length ? 201 : 400).json({ created, errors });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/proxies/start-all', async (req, res, next) => {
    try {
      const stopped = database.listProxies().filter((item) => !item.is_running);
      const results = [];
      for (const proxy of stopped) {
        try {
          await portManager.start(proxy);
          results.push({ id: proxy.id, name: proxy.name, ok: true });
        } catch (error) {
          results.push({ id: proxy.id, name: proxy.name, ok: false, error: error.message });
        }
      }
      return res.json({
        results,
        proxies: database.listProxies().map(sanitizeProxy)
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/proxies/stop-all', async (req, res, next) => {
    try {
      const running = database.listProxies().filter((item) => item.is_running || portManager.servers.has(item.id));
      const results = [];
      for (const proxy of running) {
        try {
          await portManager.stop(proxy);
          results.push({ id: proxy.id, name: proxy.name, ok: true });
        } catch (error) {
          results.push({ id: proxy.id, name: proxy.name, ok: false, error: error.message });
        }
      }
      return res.json({
        results,
        proxies: database.listProxies().map(sanitizeProxy)
      });
    } catch (error) {
      return next(error);
    }
  });

  router.patch('/proxies/:id', (req, res, next) => {
    try {
      const id = parseProxyId(req.params.id);
      const proxy = id ? database.getProxy(id) : null;
      if (!proxy) throw notFound('代理不存在');
      const name = validate(() => normalizeNodeName(req.body?.name));
      return res.json(sanitizeProxy(database.updateName(id, name)));
    } catch (error) {
      return next(error);
    }
  });

  router.delete('/proxies/:id', async (req, res, next) => {
    try {
      const id = parseProxyId(req.params.id);
      const proxy = id ? database.getProxy(id) : null;
      if (!proxy) throw notFound('代理不存在');
      if (proxy.is_running || portManager.servers.has(proxy.id)) {
        await portManager.stop(proxy);
      }
      database.deleteProxy(proxy.id);
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  router.post('/toggle-port', async (req, res, next) => {
    try {
      const id = parseProxyId(req.body?.id);
      const proxy = id ? database.getProxy(id) : null;
      if (!proxy) throw notFound('代理不存在');
      const updated = proxy.is_running
        ? await portManager.stop(proxy)
        : await portManager.start(proxy);
      return res.json(sanitizeProxy(updated));
    } catch (error) {
      return next(error);
    }
  });

  router.post('/test-proxy', async (req, res, next) => {
    try {
      const id = parseProxyId(req.body?.id);
      const proxy = id ? database.getProxy(id) : null;
      const uri = proxy?.uri || (typeof req.body?.uri === 'string' ? req.body.uri.trim() : '');
      if (!uri) throw badRequest('必须提供代理 id 或 uri');
      const result = await portManager.testProxy(uri, 'https://api.ipify.org?format=json', 15000);
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.use((req, res) => {
    res.status(404).json({ error: '接口不存在' });
  });

  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const statusCode = Number.isInteger(error.statusCode) && error.statusCode >= 400
      ? error.statusCode
      : 500;
    const safeMessage = error.safeMessage === true || (statusCode < 500 && error.safeMessage !== false);
    if (statusCode >= 500 && !safeMessage) {
      console.error('[proxy-manager] request failed:', error);
    }
    const message = safeMessage
      ? (error.message || '请求处理失败')
      : (statusCode >= 500 ? '服务器内部错误' : '请求内容无效');
    return res.status(statusCode).json({ error: message });
  });

  return {
    router,
    database,
    portManager,
    async restore() {
      const results = await portManager.restore();
      for (const item of results.filter((entry) => !entry.restored)) {
        console.error(`[proxy-manager] restore ${item.id} failed: ${item.error}`);
      }
      return results;
    },
    async close() {
      await portManager.closeAll();
      database.close();
    }
  };
}

module.exports = { createProxyManager, parseProxyInput, parseProxyId };
