'use strict';

const { summaryData } = require('../stream_common');

module.exports = {
  async getSummary({ homey, query }) {
    return summaryData(homey, query);
  },
};
