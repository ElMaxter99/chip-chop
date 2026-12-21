// Every request of the app goes through `request`: the URLs are in its callers.
angular.module("agenda").factory("backend", ["$http", "API", function ($http, API) {
  return { request: request };

  function request(method, path, data) {
    return $http({ method: method, url: API.root + path, data: data }).then(function (r) { return r.data; });
  }
}]);
