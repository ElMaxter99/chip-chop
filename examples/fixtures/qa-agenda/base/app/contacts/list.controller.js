(function () {
  "use strict";

  angular.module("agenda").controller("ContactListController", ["contacts", function (contacts) {
    var vm = this;
    vm.loading = true;
    contacts.list().then(function (items) {
      vm.items = items;
    }, function () {
      vm.error = "No se han podido cargar los contactos";
    }).finally(function () {
      vm.loading = false;
    });
  }]);
})();
