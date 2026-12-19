'use strict';

const path = require('node:path');
const express = require('express');
const { createProxyManager } = require('./router');

function parsePort(value, fallback) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : fallback;
}

function createServerApp(options = {}) {
  const rootDir = path.resolve(__dirname, '..');
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(rootDir, 'data');
  const proxyHost = options.proxyHost || process.env.PROXY_HOST || '127.0.0.1';
  const portStart = parsePort(options.portStart ?? process.env.PORT_START, 12001);
  const portEnd = parsePort(options.portEnd ?? process.env.PORT_END, 12100);

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const proxyManager = createProxyManager({
    dataDir,
    host: proxyHost,
    portStart,
    portEnd
  });

  app.use('/api', proxyManager.router);

  const publicDir = path.join(rootDir, 'public');
  app.use(express.static(publicDir, { index: 'index.html' }));

  app.use((req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  return { app, proxyManager, config: { dataDir, proxyHost, portStart, portEnd } };
}

async function startServer() {
  const host = process.env.HOST || '127.0.0.1';
  const port = parsePort(process.env.PORT, 12000);
  const { app, proxyManager, config } = createServerApp();

  const restored = await proxyManager.restore();
  const restoredCount = restored.filter((item) => item.restored).length;

  const server = await new Promise((resolve, reject) => {
    const srv = app.listen(port, host, () => resolve(srv));
    srv.once('error', reject);
  });

  console.log('');
  console.log('==================================================');
  console.log('  LocalProxy — 本地 HTTP 代理转发控制台已启动');
  console.log(`  Web UI   : http://${host}:${port}`);
  console.log(`  转发监听 : ${config.proxyHost}:${config.portStart}-${config.portEnd}`);
  if (restoredCount > 0) {
    console.log(`  自动恢复 : ${restoredCount} 个运行中节点`);
  }
  console.log('==================================================');
  console.log('');

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\n收到 ${signal}，正在关闭本地代理监听...`);
    server.close();
    try {
      await proxyManager.close();
    } catch (error) {
      console.error('关闭代理服务出错:', error);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { server, app, proxyManager };
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error('[startup] 启动失败:', error);
    process.exit(1);
  });
}

module.exports = { createServerApp, startServer };
