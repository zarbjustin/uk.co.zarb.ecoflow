'use strict';

const { streamData } = require('../stream_common');

module.exports = {
  async getFlow({ homey, query }) {
    return streamData(homey, query, { liveMonitor: true });
  },
};
