(function () {
  "use strict";

  angular.module("agenda").component("deleteDialog", {
    bindings: { name: "<", onCancel: "&", onConfirm: "&" },
    template:
      '<div class="overlay"><div role="dialog" aria-label="Eliminar contacto" data-testid="delete-contact-dialog">' +
      "<p>¿Eliminar a {{$ctrl.name}}?</p>" +
      '<button data-testid="cancel-delete" ng-click="$ctrl.onCancel()">Cancelar</button> ' +
      '<button data-testid="confirm-delete" ng-click="$ctrl.onConfirm()">Eliminar</button>' +
      "</div></div>"
  });
})();
