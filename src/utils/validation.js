'use strict';

const TYPE_VALUES = new Set(['movie', 'series']);
const ID_PATTERN = /^tt\d{1,12}(?::[A-Za-z0-9_-]{1,20}){0,4}$/;
const HASH_PATTERN = /^[0-9a-f]{40}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function validType(value) {
  return TYPE_VALUES.has(value);
}

function validId(value) {
  return typeof value === 'string' && value.length <= 80 && ID_PATTERN.test(value);
}

function validInfoHash(value) {
  return typeof value === 'string' && HASH_PATTERN.test(value);
}

function validFilename(value) {
  return (
    typeof value === 'string' &&
    value.length <= 255 &&
    !CONTROL_CHARS.test(value)
  );
}

module.exports = {
  validFilename,
  validId,
  validInfoHash,
  validType
};
