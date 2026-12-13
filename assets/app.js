/* mfrrca.com — 只做四件事：页头滚动状态、导航高亮、类型筛选、搜索。
   内容本身是服务端渲染的，JS 挂了也能看。 */
(function () {
  "use strict";

  var header = document.querySelector(".site-header");
  var list = document.getElementById("list");
  var q = document.getElementById("q");
  var count = document.getElementById("count");
  var empty = document.getElementById("empty");
  var chips = Array.prototype.slice.call(document.querySelectorAll(".chip"));

  if (header) {
    var applyScroll = function () {
      header.classList.toggle("is-scrolled", window.scrollY > 4);
    };
    applyScroll();
    window.addEventListener("scroll", applyScroll, { passive: true });
  }

  /* 导航高亮：滚动到哪个区，就把哪个区标红。 */
  var navLinks = {};
  Array.prototype.forEach.call(document.querySelectorAll(".nav-link[href^='#']"), function (a) {
    navLinks[a.getAttribute("href").slice(1)] = a;
  });
  var sections = Object.keys(navLinks)
    .map(function (id) { return document.getElementById(id); })
    .filter(Boolean);
  if (sections.length && "IntersectionObserver" in window) {
    var spy = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        Object.keys(navLinks).forEach(function (id) {
          navLinks[id].classList.toggle("is-active", id === en.target.id);
        });
      });
    }, { rootMargin: "-20% 0px -70% 0px", threshold: 0 });
    sections.forEach(function (s) { spy.observe(s); });
  }

  if (!list) return;

  var rows = Array.prototype.slice.call(list.querySelectorAll(".dl-row"));
  var total = rows.length;
  var activeKind = "all";

  function visible(row) {
    var kindOk = activeKind === "all" || row.getAttribute("data-kind") === activeKind;
    var term = (q && q.value ? q.value : "").trim().toLowerCase();
    var textOk = !term || (row.getAttribute("data-search") || "").indexOf(term) !== -1;
    return kindOk && textOk;
  }

  function render() {
    var shown = 0;
    rows.forEach(function (row) {
      var ok = visible(row);
      row.hidden = !ok;
      if (ok) shown++;
    });
    if (count) count.textContent = shown + " / " + total + " 个文件";
    if (empty) empty.hidden = shown !== 0;
  }

  chips.forEach(function (chip) {
    chip.addEventListener("click", function () {
      activeKind = chip.getAttribute("data-kind") || "all";
      chips.forEach(function (c) {
        c.setAttribute("aria-pressed", String(c === chip));
      });
      render();
    });
  });

  if (q) {
    q.addEventListener("input", render);
    q.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") {
        q.value = "";
        render();
      }
    });
  }

  /* 按 / 直接聚焦搜索框。 */
  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "/" || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    var t = ev.target || {};
    if (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable) return;
    if (!q) return;
    ev.preventDefault();
    q.focus();
  });

  render();
})();
