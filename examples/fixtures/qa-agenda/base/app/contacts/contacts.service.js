(function () {
  "use strict";

  angular.module("agenda").factory("contacts", ["$http", function ($http) {
    var base = "/api/contacts";
    var data = function (response) { return response.data; };
    return {
      list: function () { return $http.get(base).then(data); },
      get: function (id) { return $http.get(base + "/" + id).then(data); },
      notes: function (id) { return $http.get(base + "/" + id + "/notes").then(data); },
      create: function (contact) { return $http.post(base, contact).then(data); },
      update: function (id, contact) { return $http.put(base + "/" + id, contact).then(data); },
      remove: function (id) { return $http.delete(base + "/" + id).then(data); }
    };
  }]);
})();
