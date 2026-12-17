'use strict';

const { createStreamSourceService } = require('./streamSource');

function createTorrentioService(options) {
  return createStreamSourceService({
    name: 'Torrentio',
    ...options
  });
}

module.exports = {
  createTorrentioService
};
