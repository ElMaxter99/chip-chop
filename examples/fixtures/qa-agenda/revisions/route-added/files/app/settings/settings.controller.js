(function () {
  "use strict";

  angular.module("agenda").controller("SettingsController", ["$http", function ($http) {
    var vm = this;
    $http.get("/api/settings").then(function (response) { vm.settings = response.data; });
  }]);
})();
