(function () {
  "use strict";

  angular.module("agenda").config(["$stateProvider", "$urlRouterProvider", function ($stateProvider, $urlRouterProvider) {
    $urlRouterProvider.otherwise("/contacts");

    $stateProvider
      .state("login", {
        url: "/login",
        templateUrl: "app/session/login.html",
        controller: "LoginController as vm"
      })
      .state("app", {
        abstract: true,
        template:
          '<header class="top"><strong>Agenda QA</strong><nav>' +
          '<a ui-sref="app.contacts" ui-sref-active="active">Contactos</a> ' +
          '<a ng-repeat="link in layout.links" ui-state="link.state" ui-sref-active="active">{{link.label}}</a>' +
          "</nav></header><main ui-view></main>",
        controller: "LayoutController as layout"
      })
      .state("app.contacts", {
        url: "/contacts",
        templateUrl: "app/contacts/list.html",
        controller: "ContactListController as vm"
      })
      .state("app.contacts.new", {
        url: "/new",
        views: { "@app": { templateUrl: "app/contacts/form.html", controller: "ContactFormController as vm" } }
      })
      .state("app.contacts.detail", {
        url: "/{id}",
        views: { "@app": { templateUrl: "app/contacts/detail.html", controller: "ContactDetailController as vm" } }
      })
      .state("app.contacts.detail.edit", {
        url: "/edit",
        views: { "@app": { templateUrl: "app/contacts/form.html", controller: "ContactFormController as vm" } }
      })
      .state("app.reports", {
        url: "/reports",
        templateUrl: "app/reports/reports.html",
        controller: "ReportsController as vm"
      })
      // Future state: its module is downloaded the first time someone visits it.
      .state("app.stats.**", {
        url: "/stats",
        lazyLoad: function (transition) {
          return new Promise(function (resolve, reject) {
            var script = document.createElement("script");
            script.src = "app/stats/stats.module.js";
            script.onload = function () {
              window.agendaStats.register(transition.router.stateRegistry);
              resolve();
            };
            script.onerror = reject;
            document.head.appendChild(script);
          });
        }
      });
  }]);
})();
