(function () {
  "use strict";

  angular.module("agenda").controller("ContactDetailController", ["$state", "$stateParams", "contacts", function ($state, $stateParams, contacts) {
    var vm = this;
    vm.tab = "data";
    contacts.get($stateParams.id).then(function (contact) {
      vm.contact = contact;
    }, function () {
      vm.error = "No se ha podido cargar el contacto";
    });
    vm.showNotes = function () {
      vm.tab = "notes";
      contacts.notes($stateParams.id).then(function (notes) { vm.notes = notes; });
    };
    vm.askDelete = function () { vm.confirming = true; };
    vm.cancelDelete = function () { vm.confirming = false; };
    vm.remove = function () {
      contacts.remove($stateParams.id).then(function () { $state.go("app.contacts"); });
    };
  }]);
})();
