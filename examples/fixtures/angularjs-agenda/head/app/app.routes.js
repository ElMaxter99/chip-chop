(function () {
  "use strict";
  angular.module("agenda").config(routes);

  routes.$inject = ["$stateProvider", "$urlRouterProvider"];
  function routes($stateProvider, $urlRouterProvider) {
    $urlRouterProvider.otherwise("/contacts");
    $stateProvider
      .state("app", { abstract: true, templateUrl: "app/layout/shell.html", controller: "ShellController as shell" })
      .state("app.contacts", {
        url: "/contacts?search",
        templateUrl: "app/contacts/list.html",
        controller: "ContactListController",
        controllerAs: "vm"
      })
      .state("app.contacts.detail", {
        url: "/{id:int}",
        templateUrl: "app/contacts/detail.html",
        controller: "ContactDetailController as vm"
      })
      .state("app.reports", { url: "/reports", templateUrl: "app/reports/reports.html", controller: "ReportsController as vm" })
      .state("app.settings", { url: "/settings", templateUrl: "app/settings/settings.html", controller: "SettingsController as vm" });
  }
})();
