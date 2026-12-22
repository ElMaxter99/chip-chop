(function () {
  "use strict";

  angular.module("agenda").controller("LayoutController", [function () {
    this.links = [
      { state: "app.reports", label: "Informes" },
      { state: "app.stats", label: "Estadísticas" }
    ];
  }]);
})();
