(function () {
  "use strict";

  angular.module("agenda").controller("LoginController", ["$state", "session", function ($state, session) {
    var vm = this;
    vm.submit = function () {
      vm.error = "";
      session.login({ user: vm.user, password: vm.password }).then(function () {
        $state.go("app.contacts");
      }, function () {
        vm.error = "Usuario o contraseña incorrectos";
      });
    };
  }]);
})();
