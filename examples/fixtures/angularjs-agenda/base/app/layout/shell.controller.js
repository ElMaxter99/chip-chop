angular.module("agenda").controller("ShellController", ["$state", "backend", function ($state, backend) {
  this.logout = function () {
    backend.request("POST", "/logout").then(function () { $state.go("app.contacts"); });
  };
}]);
