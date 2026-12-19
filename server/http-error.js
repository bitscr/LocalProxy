'use strict';

function httpError(statusCode, message, { safeMessage = true } = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.safeMessage = safeMessage;
  return error;
}

const badRequest = (message) => httpError(400, message);
const notFound = (message) => httpError(404, message);
const conflict = (message) => httpError(409, message);
const serviceUnavailable = (message) => httpError(503, message);

module.exports = { httpError, badRequest, notFound, conflict, serviceUnavailable };
