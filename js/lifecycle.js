  // arrow-key navigation between stations (Tab already works natively)
  document.addEventListener("keydown", function (e) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    var items = Array.prototype.slice.call(document.querySelectorAll("ol.stages > li"));
    var idx = items.indexOf(document.activeElement);
    var next = e.key === "ArrowDown" ? Math.min(items.length - 1, idx + 1)
                                     : Math.max(0, idx - 1);
    items[next].focus();
    e.preventDefault();
  });
