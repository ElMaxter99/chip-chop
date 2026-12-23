(function () {
  "use strict";

  angular.module("agenda").controller("ReportsController", ["$http", function ($http) {
    var vm = this;
    vm.kind = "monthly";
    // The last part of the URL is only known at runtime: static analysis must raise an unknown.
    vm.load = function () {
      $http.get("/api/reports/" + vm.kind).then(function (response) { vm.report = response.data; }, function () {
        vm.error = "No se ha podido cargar el informe";
      });
    };
    vm.load();
  }]);
})();
