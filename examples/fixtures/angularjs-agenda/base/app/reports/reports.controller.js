angular.module("agenda").controller("ReportsController", ["$http", "$window", function ($http, $window) {
  var vm = this;
  vm.load = function (kind) {
    // The start of the URL only exists in the browser: it cannot be resolved here.
    return $http.get($window.reportsUrl + kind).then(function (r) { vm.rows = r.data; });
  };
}]);
