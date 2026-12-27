"use strict";

const { CompositeDisposable } = require("lumine");

module.exports = function bindGridScrollbars(grid, onGeometry) {
  const subscriptions = new CompositeDisposable();
  const scrollbar = lumine.scrollbars.attach(grid.scrollElement, {
    policy: "auto",
  });
  if (scrollbar) subscriptions.add(scrollbar);
  subscriptions.add(
    lumine.scrollbars.bindGrid(grid),
    lumine.scrollbars.observe(grid.scrollElement, (geometry) => {
      onGeometry?.(geometry);
      grid.setScrollEndInset(geometry.scrollEndInset || 0);
    }),
    grid.onDidNavigate(() => lumine.scrollbars.reveal(grid.scrollElement)),
  );
  return subscriptions;
};
