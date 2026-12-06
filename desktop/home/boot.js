// Cada mensaje sigue una operación real del proceso principal o de Inicio.
(function () {
  var el = document.getElementById("boot");
  if (!el) return;
  var msg = el.querySelector(".boot-msg"), sub = el.querySelector(".boot-sub");
  window.__boot = function (message, detail) {
    msg.textContent = message;
    sub.textContent = detail;
  };
  window.__bootDone = function () { el.remove(); };
})();
