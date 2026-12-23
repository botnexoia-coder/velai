/* Web corporativa de Velai: elegir bot, negocio y color; recordar el idioma. */
(function () {
  'use strict';
  document.querySelectorAll('[data-lang]').forEach(function (a) {
    a.addEventListener('click', function () {
      try { localStorage.setItem('velai-lang', a.getAttribute('data-lang')); } catch (e) {}
      if (location.hash) a.href = a.getAttribute('href').split('#')[0] + location.hash;
    });
  });
  var D = window.VELAI_WEB;
  if (!D) return;
  function find(list, id) { return list.filter(function (x) { return x.id === id; })[0]; }
  function press(attr, id) {
    document.querySelectorAll('[' + attr + ']').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute(attr) === id));
    });
  }
  function paint(key, data) {
    document.querySelectorAll('[data-t^="' + key + '."]').forEach(function (n) { n.textContent = data[n.getAttribute('data-t').slice(2)]; });
    ['src', 'href'].forEach(function (at) {
      document.querySelectorAll('[data-' + at + '^="' + key + '."]').forEach(function (n) { n.setAttribute(at, data[n.getAttribute('data-' + at).slice(2)]); });
    });
  }
  function on(attr, fn) {
    document.querySelectorAll('[' + attr + ']').forEach(function (b) {
      b.addEventListener('click', function () { var id = b.getAttribute(attr); press(attr, id); fn(id); });
    });
  }
  on('data-pick', function (id) {
    var b = find(D.bots, id), s = document.getElementById('bots');
    paint('b', b); s.style.setProperty('--sw', b.sw); s.style.setProperty('--sp', b.sp);
  });
  on('data-biz', function (id) { paint('a', find(D.biz, id)); });
  on('data-col', function (id) {
    var c = find(D.cols, id), s = document.getElementById('apps');
    s.style.setProperty('--cbg', c.bg); s.style.setProperty('--cfg', c.fg);
  });
})();
