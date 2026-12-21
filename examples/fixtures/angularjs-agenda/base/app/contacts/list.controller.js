(function () {
  "use strict";
  angular.module("agenda").controller("ContactListController", ContactListController);

  ContactListController.$inject = ["$state", "ContactsService"];
  function ContactListController($state, ContactsService) {
    var vm = this;
    vm.items = [];
    vm.open = open;
    vm.askExport = function () { vm.exporting = { format: "csv" }; };
    vm.closeExport = function () { vm.exporting = null; };
    activate();

    function activate() {
      ContactsService.list().then(function (items) { vm.items = items; });
    }
    function open(contact) {
      $state.go("app.contacts.detail", { id: contact.id });
    }
  }
})();
