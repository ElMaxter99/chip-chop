(function () {
  "use strict";

  // Loaded on demand by the "app.stats.**" future state (app.routes.js).
  window.agendaStats = {
    register: function (registry) {
      registry.register({
        name: "app.stats",
        url: "/stats",
        template: "<h1>Estadísticas</h1><p>Contactos guardados: {{vm.total}}</p>",
        controllerAs: "vm",
        controller: ["$http", function ($http) {
          var vm = this;
          $http.get("/api/stats").then(function (response) { vm.total = response.data.total; });
        }]
      });
    }
  };
})();
