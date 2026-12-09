'use strict';

// One widget as a line of text in the catalogue page.
function renderWidget(widget) {
  return `${widget.name} (#${widget.id})`;
}

module.exports = { renderWidget };
