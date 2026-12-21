(function () {
  "use strict";

  angular.module("agenda").controller("ContactFormController", ["$state", "$stateParams", "contacts", function ($state, $stateParams, contacts) {
    var vm = this;
    var id = $stateParams.id;
    vm.contact = {};
    vm.title = id ? "Editar contacto" : "Nuevo contacto";
    if (id) contacts.get(id).then(function (contact) { vm.contact = contact; });
    vm.save = function () {
      var saved = id ? contacts.update(id, vm.contact) : contacts.create(vm.contact);
      saved.then(function (contact) { $state.go("app.contacts.detail", { id: contact.id }); });
    };
  }]);
})();
