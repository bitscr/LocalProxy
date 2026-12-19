'use strict';

const { parseUuid, formatUuid } = require('./uuid');
const {
  VERSION,
  COMMAND,
  ADDRESS_TYPE,
  encodeAddress,
  encodeRequestHeader,
  decodeResponseHeader,
  responseHeaderSize
} = require('./vless-header');
const { OPCODE, WebSocketConnection, upgrade, encodeFrame, acceptKeyFor } = require('./websocket');
const { parseVlessLink, isVlessLink } = require('./link');
const {
  CloudflareEdgePool,
  CLOUDFLARE_IPV4_RANGES,
  measureEdge,
  resolveHost,
  sampleFromCidr
} = require('./cf-edges');
const {
  VlessDialer,
  VlessTunnelError,
  TunnelStream,
  createVlessDialer,
  openVlessTunnel
} = require('./dialer');
const { VlessHttpProxy } = require('./http-proxy');

module.exports = {
  parseVlessLink,
  isVlessLink,
  parseUuid,
  formatUuid,
  VERSION,
  COMMAND,
  ADDRESS_TYPE,
  encodeAddress,
  encodeRequestHeader,
  decodeResponseHeader,
  responseHeaderSize,
  OPCODE,
  WebSocketConnection,
  upgrade,
  encodeFrame,
  acceptKeyFor,
  CloudflareEdgePool,
  CLOUDFLARE_IPV4_RANGES,
  measureEdge,
  resolveHost,
  sampleFromCidr,
  VlessDialer,
  VlessTunnelError,
  TunnelStream,
  createVlessDialer,
  openVlessTunnel,
  VlessHttpProxy
};
