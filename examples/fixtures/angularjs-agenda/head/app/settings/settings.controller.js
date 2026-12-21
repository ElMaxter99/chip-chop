angular.module("agenda").controller("SettingsController", ["backend", function (backend) {
  var vm = this;
  vm.save = function () { return backend.request("PUT", "/settings", vm.values); };
}]);
