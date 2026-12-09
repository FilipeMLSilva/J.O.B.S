'use strict';

// The widget as the API serves it.
function toResponse(widget) {
  return { id: widget.id, name: widget.name };
}

module.exports = { toResponse };
