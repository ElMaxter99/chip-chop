(function () {
  "use strict";

  angular.module("agenda").factory("session", ["$http", "$window", function ($http, $window) {
    var KEY = "agenda.session";
    return {
      active: function () { return !!$window.sessionStorage.getItem(KEY); },
      login: function (credentials) {
        return $http.post("/api/login", credentials).then(function (response) {
          $window.sessionStorage.setItem(KEY, response.data.token);
        });
      }
    };
  }]);
})();
