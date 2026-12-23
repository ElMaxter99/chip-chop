(function () {
  "use strict";

  angular.module("agenda", ["ui.router"])
    .config(["$locationProvider", function ($locationProvider) {
      $locationProvider.hashPrefix("!");
    }])
    // Third-party traffic and a live channel, as many real apps have. The suite checks that both are blocked.
    .run(["$http", "$window", function ($http, $window) {
      $http.post("https://telemetry.example.com/v1/visits", { app: "agenda" }).catch(angular.noop);
      try {
        var live = new $window.WebSocket("ws://" + $window.location.host + "/live");
        live.onerror = angular.noop;
      } catch (e) { /* the app works without the live channel */ }
    }])
    .run(["$transitions", "session", function ($transitions, session) {
      $transitions.onStart({ to: "app.**" }, function (transition) {
        if (!session.active()) return transition.router.stateService.target("login");
      });
    }]);
})();
