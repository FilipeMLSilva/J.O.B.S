'use strict';
const request = require('request');

// Fetches one widget by id from the upstream catalogue.
function getWidget(baseUrl, id, callback) {
  request({ url: `${baseUrl}/widgets/${id}`, json: true }, (err, res, body) => {
    if (err) return callback(err);
    callback(null, body);
  });
}

module.exports = { getWidget };
